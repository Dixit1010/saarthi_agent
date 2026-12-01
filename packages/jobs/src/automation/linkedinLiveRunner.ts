import { Page } from 'playwright';
import { prisma } from '@saarthi/database';
import { getAgentConfig } from '../configLoader.js';
import { HumanEmulation } from './humanEmulation.js';
import { resolveQuestionAnswer } from '../answers/answerBank.js';
import { generateGroqApplicationAnswer } from '../answers/groqAnswerHelper.js';
import { resolveBestResumePdfPath } from './fieldMapper.js';
import { ManualAuthHelper } from './manualAuthHelper.js';
import { agentState } from '../state/agentStateManager.js';
import { telegramNotifier } from '../telegram/telegramNotifier.js';

export interface LinkedInRunOptions {
  page: Page;
  maxApplications?: number;
  query?: string;
  dryRun?: boolean;
  manualAuthTimeoutSeconds?: number;
  interactive?: boolean;
  onProgress?: (message: string) => void;
}

export interface LiveJobResult {
  title: string;
  company: string;
  location?: string;
  jobUrl: string;
  platform: 'LINKEDIN' | 'INSTAHYRE' | 'HIRING_CAFE' | 'NAUKRI' | 'AMAZON' | 'SIEMENS' | 'OTHER';
  status: 'APPLIED' | 'SKIPPED' | 'ALREADY_APPLIED' | 'FAILED';
  reason?: string;
}

export class LinkedInLiveRunner {
  static async run(options: LinkedInRunOptions): Promise<LiveJobResult[]> {
    const { page, onProgress, dryRun = false } = options;
    const config = getAgentConfig();
    const cand = config.candidate;
    const results: LiveJobResult[] = [];

    const log = (msg: string) => {
      console.log(`[LinkedInRunner] ${msg}`);
      if (onProgress) onProgress(msg);
    };

    const LINKEDIN_HARD_DAILY_LIMIT = Math.min(
      config.automation.dailyApplicationLimit || 50,
      50
    );

    // Check how many LinkedIn applications have already been submitted today in DB
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const todayAppliedDbCount = await prisma.application
      .count({
        where: {
          status: 'APPLIED',
          appliedAt: { gte: startOfToday },
          job: {
            sources: {
              some: {
                sourceName: { in: ['LinkedIn', 'linkedin', 'LinkedIn Easy Apply'] },
              },
            },
          },
        },
      })
      .catch(() => 0);

    const remainingAllowed = Math.max(0, LINKEDIN_HARD_DAILY_LIMIT - todayAppliedDbCount);
    const maxApplications = Math.min(
      options.maxApplications || LINKEDIN_HARD_DAILY_LIMIT,
      remainingAllowed
    );

    log(`LinkedIn Daily Status: ${todayAppliedDbCount}/${LINKEDIN_HARD_DAILY_LIMIT} applied today. Can submit up to ${maxApplications} more this session.`);

    if (maxApplications <= 0) {
      log(`🛑 LinkedIn daily cap of ${LINKEDIN_HARD_DAILY_LIMIT} applications already reached today (${todayAppliedDbCount} submitted). Halting LinkedIn Easy Apply to prevent account flags.`);
      void telegramNotifier.notifyLinkedInDailyLimitReached(todayAppliedDbCount, LINKEDIN_HARD_DAILY_LIMIT);
      return results;
    }

    // High-callback query targets: prioritize local Delhi NCR (3-5x higher recruiter response)
    // and low-competition Embedded / C++ / .NET / focused SDE-1 niches in Past 24 Hours (sorted by Most Recent).
    interface LinkedInSearchTarget {
      keywords: string;
      location: string;
      timeRange: 'r86400' | 'r259200' | 'r604800';
      entryFilter?: boolean;
    }

    const searchTargets: LinkedInSearchTarget[] = options.query
      ? [{ keywords: options.query, location: 'India', timeRange: 'r259200', entryFilter: true }]
      : [
          // 1. Local Delhi NCR / Noida / Gurgaon (Highest interview callback rate for immediate local candidates)
          { keywords: 'Embedded Software Engineer', location: 'Delhi, India', timeRange: 'r259200', entryFilter: true },
          { keywords: 'Firmware Engineer', location: 'Delhi, India', timeRange: 'r259200', entryFilter: true },
          { keywords: 'C++ Developer', location: 'Delhi, India', timeRange: 'r259200', entryFilter: true },
          { keywords: 'Backend Engineer Node.js', location: 'Delhi, India', timeRange: 'r86400', entryFilter: true },
          { keywords: 'C# .NET Developer', location: 'Delhi, India', timeRange: 'r259200', entryFilter: true },
          { keywords: 'SDE 1 Software Engineer', location: 'Delhi, India', timeRange: 'r86400', entryFilter: true },

          // 2. Low-Competition Embedded / Firmware / Systems / C++ (Pan-India, Past 24h Most Recent)
          { keywords: 'Embedded C Developer', location: 'India', timeRange: 'r86400', entryFilter: true },
          { keywords: 'Embedded Firmware Engineer', location: 'India', timeRange: 'r86400', entryFilter: true },
          { keywords: 'Embedded Linux Engineer', location: 'India', timeRange: 'r259200', entryFilter: true },
          { keywords: 'RTOS Microcontroller Engineer', location: 'India', timeRange: 'r259200', entryFilter: true },
          { keywords: 'C++ Software Engineer', location: 'India', timeRange: 'r86400', entryFilter: true },
          { keywords: 'Systems Software Engineer', location: 'India', timeRange: 'r259200', entryFilter: true },

          // 3. C# / .NET / Python Automation + Focused Backend (High fit with Kimbal experience)
          { keywords: '.NET Core Backend Developer', location: 'India', timeRange: 'r86400', entryFilter: true },
          { keywords: 'Node.js TypeScript Backend', location: 'India', timeRange: 'r86400', entryFilter: true },
          { keywords: 'Associate Software Engineer', location: 'India', timeRange: 'r86400', entryFilter: true },
          {
            keywords:
              '("Member of Technical Staff" OR "MTS" OR "R&D Engineer") AND ("C++" OR "Embedded" OR "System Software" OR "Backend") NOT ("Senior" OR "Sr" OR "Lead" OR "Staff" OR "Principal" OR "Manager")',
            location: 'India',
            timeRange: 'r259200',
            entryFilter: true,
          },
        ];

    const seenQueries = new Set<string>(searchTargets.map((t) => `${t.keywords.toLowerCase()}::${t.location.toLowerCase()}`));

    // Helper: strictly reject irrelevant roles (Sales, DevOps, VoIP, SAP, QA, Support, HR, Quant, etc.)
    const isRelevantSoftwareRole = (title: string): { ok: boolean; reason?: string } => {
      const t = title.trim();
      if (
        /\b(senior|sr\.?|staff|principal|lead|manager|director|vp|head|architect|chief|cto|ceo|founding|sde\s*[-–]?\s*[234]|sde\s*(ii|iii|iv)|engineer\s*(ii|iii|iv|[234])|l[456]|level\s*[345])\b/i.test(
          t
        )
      ) {
        return { ok: false, reason: 'Seniority mismatch (>3 YOE / SDE-2+ / Leadership)' };
      }
      if (
        /\b(sales|business development|bdm|bde|marketing|recruiter|hr|human resource|talent acquisition|customer support|technical support|bpo|voice process|field sales|account executive|inside sales|aveva|sap|salesforce|servicenow|workday|oracle apps|voip|network admin|devops|devsecops|site reliability|sre|cloud admin|aws admin|sysadmin|system admin|manual test|qa analyst|quality analyst|sdet|seo|content writer|graphic designer|ui\/ux|ux designer|product designer|wordpress|shopify|drupal|php|laravel|magento|flutter|ios developer|android developer|swift|kotlin|quantitative researcher|quant researcher|research assistant|intern\b|internship|trainer|tutor|faculty|professor|data entry|analyst|consultant|solution expert)\b/i.test(
          t
        )
      ) {
        return { ok: false, reason: `Non-target role family (${t})` };
      }
      const hasPositiveTechSignal =
        /\b(software|sde|developer|engineer|embedded|firmware|c\+\+|c\/c\+\+|rtos|linux|kernel|driver|bsp|iot|backend|back-end|back end|full[\s-]?stack|node\.?js|typescript|\.net|c#|csharp|python|system|systems|mts|member of technical staff|r&d|programmer|eda|application developer)\b/i.test(
          t
        );
      if (!hasPositiveTechSignal) {
        return { ok: false, reason: `Title lacks target engineering signal (${t})` };
      }
      return { ok: true };
    };

    let appliedCount = 0;

    // 1. Verify Authenticated LinkedIn Session (required for real LinkedIn Easy Apply submissions)
    log('Checking LinkedIn session status...');
    await page.goto('https://www.linkedin.com/feed/', { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
    await page.waitForTimeout(2000);

    const initialAuth = await ManualAuthHelper.checkLoginStatus(page, 'LINKEDIN');
    let isAuthenticated = !initialAuth.isLoginRequired && !initialAuth.isChallenge;

    if (!isAuthenticated) {
      const liUser = config.credentials?.linkedin?.username || process.env.LINKEDIN_EMAIL || '';
      const liPass = config.credentials?.linkedin?.password || process.env.LINKEDIN_PASSWORD || '';
      if (liUser && liPass) {
        log('Attempting automatic LinkedIn sign-in with configured credentials...');
        await page.goto('https://www.linkedin.com/login', { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
        await page.fill('input#username', liUser).catch(() => {});
        await page.fill('input#password', liPass).catch(() => {});
        await page.click('button[type="submit"]').catch(() => {});
        await page.waitForTimeout(4000);
        const postLogin = await ManualAuthHelper.checkLoginStatus(page, 'LINKEDIN');
        isAuthenticated = !postLogin.isLoginRequired && !postLogin.isChallenge;
      }
    }

    if (!isAuthenticated) {
      const authTimeout = options.manualAuthTimeoutSeconds ?? 180;
      log(
        `🔐 LinkedIn login required — opened LinkedIn sign-in window on host laptop (email pre-filled). Waiting up to ${authTimeout}s for you to sign in...`
      );
      const authResult = await ManualAuthHelper.ensureAuthenticated({
        page,
        platform: 'LINKEDIN',
        timeoutSeconds: authTimeout,
        interactive: false,
        onLog: (m) => log(`[Auth] ${m}`),
      });
      isAuthenticated = authResult.authenticated;
    }

    if (!isAuthenticated) {
      log(
        '❌ LinkedIn session is not signed in. Easy Apply requires an authenticated LinkedIn session so applications appear under LinkedIn -> My Jobs -> Applied. Please sign in to LinkedIn in the Saarthi Chrome window on your laptop and try again.'
      );
      return results;
    }

    log('✅ LinkedIn session authenticated! Starting Easy Apply search & submission...');

    // 1b. Actively harvest fresh Job Alert queries from LinkedIn In-App Notifications
    if (!options.query) {
      try {
        log('🔔 Checking LinkedIn Notifications for fresh Job Alert queries...');
        await page
          .goto('https://www.linkedin.com/notifications/?filter=jobs', {
            waitUntil: 'domcontentloaded',
            timeout: 20000,
          })
          .catch(() => {});
        await page.waitForTimeout(3000);

        const notificationQueries = await page.evaluate(() => {
          const list: string[] = [];
          const anchors = Array.from(document.querySelectorAll('a'));
          for (const a of anchors) {
            const href = a.href || '';
            if (href.includes('/jobs/search') || href.includes('/jobs/search-results')) {
              try {
                const urlObj = new URL(href);
                const kw = urlObj.searchParams.get('keywords');
                if (kw && !list.includes(kw)) {
                  list.push(kw.trim());
                }
              } catch {
                // Ignore parse error
              }
            }
          }
          return list;
        });

        if (notificationQueries.length > 0) {
          const cleanNotifQueries = notificationQueries.filter(
            (nq) =>
              nq.length >= 4 &&
              !/posted in the past/i.test(nq) &&
              !/^adobe software$/i.test(nq.trim())
          );
          if (cleanNotifQueries.length > 0) {
            log(
              `🔔 Harvested ${cleanNotifQueries.length} clean job alert queries from Notifications tab (filtering noisy prompts)!`
            );
            for (const nq of cleanNotifQueries.slice(0, 4)) {
              const key = `${nq.toLowerCase()}::india`;
              if (!seenQueries.has(key)) {
                seenQueries.add(key);
                searchTargets.push({
                  keywords: nq,
                  location: 'India',
                  timeRange: 'r86400',
                  entryFilter: true,
                });
              }
            }
          }
        }
      } catch (err: any) {
        log(`Notice: Could not read notifications tab (${err.message}). Proceeding with standard queries.`);
      }
    }

    // 2. Authenticated LinkedIn Easy Apply Loop (Sorted by Most Recent + Past 24h/72h + Entry/Associate)
    for (let qIdx = 0; qIdx < searchTargets.length; qIdx++) {
      if (appliedCount >= maxApplications) break;
      if (agentState.isPaused()) {
        log('Agent is currently PAUSED. Halting LinkedIn scan at query checkpoint.');
        break;
      }
      const target = searchTargets[qIdx]!;
      const targetQuery = target.keywords;

      // f_AL=true: Easy Apply | sortBy=DD: Most Recent first (be in first 20-50 applicants!)
      // f_TPR=r86400 (24h) / r259200 (3d) | f_E=2%2C3: Entry level & Associate (0-3 YOE)
      const expParam = target.entryFilter ? '&f_E=2%2C3' : '';
      const searchUrl = `https://www.linkedin.com/jobs/search/?keywords=${encodeURIComponent(
        targetQuery
      )}&location=${encodeURIComponent(target.location)}&f_TPR=${target.timeRange}&sortBy=DD&f_AL=true${expParam}`;

      log(
        `[Easy Apply ${qIdx + 1}/${searchTargets.length}] Searching (${target.location}, ${target.timeRange === 'r86400' ? '24h' : '72h'}, Most Recent): "${targetQuery}"...`
      );

      await page.goto(searchUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch((e) => {
        log(`Navigation warning: ${e.message}`);
      });

      await page.waitForTimeout(3000);

      // Discover Job Cards on Left Rail (supports both classic LinkedIn Jobs and 2026 /jobs/search-results SDUI)
      log('Scanning LinkedIn Easy Apply results...');
      await page
        .waitForSelector(
          'div[role="button"]:has(button[aria-label^="Dismiss "]), .jobs-search-results-list, .scaffold-layout__list, li.scaffold-layout__list-item, div[data-job-id]',
          { timeout: 12000 }
        )
        .catch(() => {});

      await page.waitForTimeout(1500);

      const jobCardHandles = await page.$$(
        'div[role="button"]:has(button[aria-label^="Dismiss "]), li.scaffold-layout__list-item, li.jobs-search-results__list-item, div.job-card-container, div[data-job-id]'
      );
      log(`Found ${jobCardHandles.length} Easy Apply job card(s) for "${targetQuery}".`);

      if (jobCardHandles.length === 0) {
        log('No Easy Apply jobs found for this query. Moving to next query.');
        continue;
      }

      for (let i = 0; i < jobCardHandles.length; i++) {
        if (appliedCount >= maxApplications) {
          log(`Reached maximum application limit (${maxApplications}). Stopping.`);
          break;
        }
        if (agentState.isPaused()) {
          log('Agent is currently PAUSED. Halting LinkedIn scan immediately.');
          break;
        }
        if (await this.detectBotOrSecurityChallenge(page, log)) {
          break;
        }

        const card = jobCardHandles[i];
        if (!card) continue;

        try {
          // Ensure any leftover Easy Apply <dialog open> from a previous card is closed before clicking the next card
          const lingeringModalDismiss = await page.$(
            'dialog[open] button[aria-label="Dismiss"], .jobs-easy-apply-modal button[aria-label="Dismiss"], div[role="dialog"] button[aria-label="Dismiss"]'
          );
          if (lingeringModalDismiss && (await lingeringModalDismiss.isVisible().catch(() => false))) {
            await HumanEmulation.naturalClick(page, lingeringModalDismiss);
            await HumanEmulation.sleep(500, 900);
            const discardConfirm = await page.$('button:has-text("Discard")');
            if (discardConfirm && (await discardConfirm.isVisible().catch(() => false))) {
              await HumanEmulation.naturalClick(page, discardConfirm);
              await HumanEmulation.sleep(500, 900);
            }
          }

          await card.scrollIntoViewIfNeeded().catch(() => {});
          await HumanEmulation.naturalClick(page, card);
          await HumanEmulation.sleep(2200, 3600);

          if (agentState.isPaused()) {
            log('Agent is currently PAUSED. Halting LinkedIn scan immediately.');
            break;
          }

          // Extract job details from detail pane (supports 2026 SDUI + classic top-card)
          const details = await page.evaluate(() => {
            const viewLink = document.querySelector('a[href*="/jobs/view/"]') as HTMLAnchorElement | null;
            const titleEl =
              document.querySelector(
                '.job-details-jobs-unified-top-card__job-title, .jobs-unified-top-card__job-title, h1'
              ) || viewLink;
            const companyLinks = Array.from(document.querySelectorAll('a[href*="/company/"]')).filter(
              (a) => (a.textContent || '').trim().length > 0 && !(a.textContent || '').includes('followers')
            );
            const companyEl =
              document.querySelector(
                '.job-details-jobs-unified-top-card__company-name, .jobs-unified-top-card__company-name'
              ) || companyLinks[0];
            const locEl = document.querySelector(
              '.job-details-jobs-unified-top-card__primary-description-container, .job-details-jobs-unified-top-card__primary-description, .jobs-unified-top-card__primary-description'
            );
            const bodyText = document.body.innerText || '';
            const hasEasyApplyBtn =
              document.querySelector(
                'button[aria-label*="Easy Apply"], a[aria-label*="Easy Apply"], button.jobs-apply-button'
              ) !== null;
            const isAlreadyApplied =
              !hasEasyApplyBtn &&
              (bodyText.includes('Application submitted') || bodyText.includes('Applied on'));

            return {
              title: titleEl?.textContent?.replace(/\s+/g, ' ')?.trim() || 'Software Engineer',
              company: companyEl?.textContent?.replace(/\s+/g, ' ')?.trim() || 'Company',
              location: locEl?.textContent?.trim()?.split('·')[0]?.trim() || 'India',
              viewHref: viewLink?.href || '',
              isAlreadyApplied,
            };
          });

          const rawPageUrl = details.viewHref || page.url();
          const jobIdMatch = rawPageUrl.match(/currentJobId=(\d+)/) || rawPageUrl.match(/\/jobs\/view\/(\d+)/);
          const currentUrl = jobIdMatch?.[1]
            ? `https://www.linkedin.com/jobs/view/${jobIdMatch[1]}/`
            : rawPageUrl.split('?')[0] || rawPageUrl;

          log(`Inspecting [${i + 1}/${jobCardHandles.length}]: ${details.title} at ${details.company}`);

          // Strict role relevance & seniority gate (prevents wasting quota on Sales/DevOps/QA/SDE-2+ roles)
          const roleCheck = isRelevantSoftwareRole(details.title);
          if (!roleCheck.ok) {
            log(`Skipping non-target role: ${details.title} (${roleCheck.reason})`);
            results.push({
              title: details.title,
              company: details.company,
              location: details.location,
              jobUrl: currentUrl,
              platform: 'LINKEDIN',
              status: 'SKIPPED',
              reason: roleCheck.reason || 'Role mismatch',
            });
            continue;
          }

          if (details.isAlreadyApplied) {
            log(`Skipping: Already applied on LinkedIn.`);
            results.push({
              title: details.title,
              company: details.company,
              location: details.location,
              jobUrl: currentUrl,
              platform: 'LINKEDIN',
              status: 'ALREADY_APPLIED',
              reason: 'Already applied on LinkedIn',
            });
            continue;
          }

          // Check for Easy Apply button
          const applyBtn = await page.$(
            'button[aria-label="Easy Apply to this job"], button[aria-label*="Easy Apply"], a[aria-label*="Easy Apply"], button.jobs-apply-button, button:has-text("Easy Apply")'
          );

          if (!applyBtn || !(await applyBtn.isVisible().catch(() => false))) {
            log(`No direct Easy Apply button on this card. Skipping.`);
            results.push({
              title: details.title,
              company: details.company,
              location: details.location,
              jobUrl: currentUrl,
              platform: 'LINKEDIN',
              status: 'SKIPPED',
              reason: 'External application required',
            });
            continue;
          }

          // Simulate a human reading the job description (4–7s with smooth scroll & mouse movement) before clicking Easy Apply
          await HumanEmulation.simulateReadingJobDescription(page);
          if (agentState.isPaused()) {
            log('Agent is currently PAUSED. Halting before clicking Easy Apply.');
            break;
          }

          log(`Clicking "Easy Apply" on ${details.company} (${details.title})...`);
          await HumanEmulation.naturalClick(page, applyBtn);
          await HumanEmulation.sleep(2400, 3800);

          // Check if Easy Apply modal dialog opened (supports 2026 <dialog open> + classic .jobs-easy-apply-modal)
          const modal = await page.$(
            'dialog[open], dialog, .jobs-easy-apply-modal, div.jobs-easy-apply-content, div[role="dialog"]'
          );
          if (!modal) {
            log('Easy Apply modal did not open. Moving to next card.');
            continue;
          }

          // Process Multi-Step Easy Apply Modal (up to 10 steps)
          let modalDone = false;
          let stepCount = 0;

          while (!modalDone && stepCount < 10) {
            if (agentState.isPaused()) {
              log('Agent is currently PAUSED. Stopping Easy Apply modal progression.');
              break;
            }
            stepCount++;
            await HumanEmulation.sleep(1600, 2800);

            // Step A: Fill all fields visible on the current modal step BEFORE checking Submit/Next
            await this.fillEasyApplyModalStep(page, details.title, details.company, cand, log);
            await HumanEmulation.jiggleMouse(page);
            await HumanEmulation.sleep(1200, 2400);

            // Step B: Check if "Submit application" button is visible on this step
            const submitBtn = await page.$(
              'dialog[open] button[aria-label*="Submit application"], dialog[open] button:has-text("Submit application"), button[aria-label*="Submit application"], button:has-text("Submit application")'
            );

            if (submitBtn && (await submitBtn.isVisible().catch(() => false))) {
              if (agentState.isPaused()) {
                log('Agent is currently PAUSED. Skipping final submission click.');
                break;
              }
              // Uncheck "Follow <Company>" checkbox if present so we keep the user's feed clean
              await page
                .evaluate(() => {
                  const followCb = document.querySelector(
                    'input#follow-company-checkbox'
                  ) as HTMLInputElement | null;
                  if (followCb && followCb.checked) {
                    const label = document.querySelector('label[for="follow-company-checkbox"]') as HTMLElement | null;
                    if (label) label.click();
                    else followCb.click();
                  }
                })
                .catch(() => {});

              if (dryRun) {
                log(`[DRY RUN] Ready to submit Easy Apply to ${details.company}. Skipping final submit click.`);
                modalDone = true;
                break;
              }

              log(`Submitting LinkedIn Easy Apply application to ${details.company}...`);
              await HumanEmulation.naturalClick(page, submitBtn);
              await HumanEmulation.sleep(3500, 5200);

              modalDone = true;
              appliedCount++;
              agentState.recordSubmission();

              // Dismiss post-application confirmation dialog ("Application submitted" -> "Done" / "Dismiss")
              const doneBtn = await page.$(
                'dialog[open] button:has-text("Done"), dialog[open] button[aria-label="Dismiss"], button:has-text("Done"), button[aria-label="Dismiss"], div[role="dialog"] button.artdeco-modal__dismiss'
              );
              if (doneBtn && (await doneBtn.isVisible().catch(() => false))) {
                await HumanEmulation.naturalClick(page, doneBtn);
                await HumanEmulation.sleep(1000, 1800);
              }

              // Record genuine LinkedIn Easy Apply submission in DB
              await this.recordApplicationInDb({
                title: details.title,
                company: details.company,
                location: details.location,
                jobUrl: currentUrl,
                platform: 'LINKEDIN',
              });

              const totalToday = todayAppliedDbCount + appliedCount;
              void telegramNotifier.notifyApplicationSubmitted({
                title: details.title,
                company: details.company,
                platform: 'LINKEDIN',
                jobUrl: currentUrl,
                dryRun: false,
              });

              if (totalToday >= LINKEDIN_HARD_DAILY_LIMIT) {
                log(`🛑 LinkedIn daily cap reached (${totalToday}/${LINKEDIN_HARD_DAILY_LIMIT}). Stopping further Easy Apply submissions today.`);
                void telegramNotifier.notifyLinkedInDailyLimitReached(totalToday, LINKEDIN_HARD_DAILY_LIMIT);
              } else if (totalToday === 25 || totalToday === 40 || totalToday === 45) {
                log(`⚠️ LinkedIn applications today: ${totalToday}/${LINKEDIN_HARD_DAILY_LIMIT}`);
              }

              results.push({
                title: details.title,
                company: details.company,
                location: details.location,
                jobUrl: currentUrl,
                platform: 'LINKEDIN',
                status: 'APPLIED',
              });

              log(
                `✅ Submitted LinkedIn Easy Apply to ${details.company} (${details.title})! Now visible in LinkedIn -> My Jobs -> Applied. Total applied: ${appliedCount}`
              );

              // Enforce mandatory ~2-minute (120s–138s) human cooldown gap before the next LinkedIn application
              if (appliedCount < maxApplications && !agentState.isPaused()) {
                await this.waitTwoMinutesBetweenApplications(page, log);
              }
              break;
            }

            // Step C: Click "Next" or "Review" to advance the modal
            const nextBtn = await page.$(
              'dialog[open] button[aria-label*="Continue to next step"], dialog[open] button[aria-label*="Review your application"], dialog[open] button:has-text("Next"), dialog[open] button:has-text("Review"), button[aria-label*="Continue to next step"], button[aria-label*="Review your application"], button:has-text("Next"), button:has-text("Review")'
            );

            if (nextBtn && (await nextBtn.isVisible().catch(() => false))) {
              await HumanEmulation.naturalClick(page, nextBtn);
              await HumanEmulation.sleep(1800, 2600);

              // Check if LinkedIn inline validation error occurred (e.g., "Enter a whole number" or unfilled required field)
              const hasValidationError = await page
                .evaluate(() => {
                  const errors = document.querySelectorAll(
                    'dialog[open] [role="alert"], dialog[open] .artdeco-inline-feedback--error, .jobs-easy-apply-modal .artdeco-inline-feedback--error, div[role="dialog"] .artdeco-inline-feedback--error'
                  );
                  return errors.length > 0;
                })
                .catch(() => false);

              if (hasValidationError) {
                log('Fixing inline validation requirement on Easy Apply step...');
                await this.fixEasyApplyValidationErrors(page, cand);
                await HumanEmulation.sleep(900, 1500);
                await HumanEmulation.naturalClick(page, nextBtn);
                await HumanEmulation.sleep(1800, 2600);
              }
            } else {
              log('Notice: Easy Apply modal has no Next/Review/Submit button. Closing modal.');
              break;
            }
          }

          // Clean up modal if it didn't submit
          if (!modalDone) {
            const dismissBtn = await page.$(
              'dialog[open] button[aria-label="Dismiss"], button[aria-label="Dismiss"], button.artdeco-modal__dismiss, button:has-text("Done")'
            );
            if (dismissBtn && (await dismissBtn.isVisible().catch(() => false))) {
              await HumanEmulation.naturalClick(page, dismissBtn);
              await HumanEmulation.sleep(800, 1400);
              const discardBtn = await page.$(
                'button[data-control-name="discard_application_confirm_btn"], button:has-text("Discard")'
              );
              if (discardBtn && (await discardBtn.isVisible().catch(() => false))) {
                await HumanEmulation.naturalClick(page, discardBtn);
                await HumanEmulation.sleep(800, 1400);
              }
            }
          }

          // Polite human cadence between inspecting cards
          await HumanEmulation.sleep(5000, 8500);
        } catch (err: any) {
          log(`Error processing job card: ${err.message}`);
        }
      }
    }

    log(`LinkedIn Runner complete! Genuinely submitted ${appliedCount} Easy Apply application(s) on LinkedIn.`);
    return results;
  }

  /**
   * Comprehensive filler for a single step inside LinkedIn's `.jobs-easy-apply-modal`.
   * Handles file uploads, textareas, text/number/tel inputs, city typeaheads, <select> dropdowns,
   * <fieldset> radio buttons, and required checkboxes using Answer Bank + Groq AI.
   */
  private static async fillEasyApplyModalStep(
    page: Page,
    jobTitle: string,
    company: string,
    cand: any,
    log: (msg: string) => void
  ): Promise<void> {
    // 1. Smart Role-Matched Resume Selection / Upload (Embedded vs FullStack SDE)
    const bestPdf = resolveBestResumePdfPath(jobTitle);
    const desiredResumeKey = bestPdf?.toLowerCase().includes('embedded') ? 'embedded' : 'fullstack';
    const fileInputs = await page.$$(
      'dialog[open] input[type="file"], dialog input[type="file"], .jobs-easy-apply-modal input[type="file"], div[role="dialog"] input[type="file"]'
    );
    for (const fi of fileInputs) {
      const resumeState = await page
        .evaluate((desiredKey) => {
          const dlg = document.querySelector('dialog[open], dialog, .jobs-easy-apply-modal, div[role="dialog"]');
          if (!dlg) return { matched: false, switched: false };

          const cards = Array.from(
            dlg.querySelectorAll(
              '.jobs-document-upload-redesign-card__container, .ui-attachment--pdf, [class*="resume-card" i]'
            )
          );
          const selectedCard = cards.find(
            (c) =>
              c.className.includes('selected') ||
              c.querySelector('input[type="radio"]:checked, button[aria-label*="Selected" i]') !== null
          );

          const selectedText = (selectedCard?.textContent || '').toLowerCase();
          if (selectedText && selectedText.includes(desiredKey)) {
            return { matched: true, switched: false };
          }

          // Try clicking an already-uploaded saved resume card that matches desiredKey
          const matchingCard = cards.find((c) => (c.textContent || '').toLowerCase().includes(desiredKey));
          if (matchingCard) {
            const chooseBtn = matchingCard.querySelector(
              'button, input[type="radio"], label'
            ) as HTMLElement | null;
            if (chooseBtn) chooseBtn.click();
            else (matchingCard as HTMLElement).click();
            return { matched: true, switched: true };
          }

          return { matched: false, switched: false };
        }, desiredResumeKey)
        .catch(() => ({ matched: false, switched: false }));

      if (resumeState.switched) {
        log(`Switched LinkedIn saved resume to role-matched (${desiredResumeKey}) version!`);
        await HumanEmulation.sleep(700, 1200);
      } else if (!resumeState.matched && bestPdf) {
        log(`Uploading role-matched resume PDF (${bestPdf.split(/[\\/]/).pop()})...`);
        await fi.setInputFiles(bestPdf).catch(() => {});
        await HumanEmulation.sleep(1000, 1500);
      }
    }

    // 2. Fill empty visible <textarea> elements using Answer Bank + Groq AI
    const textareas = await page.$$(
      'dialog[open] textarea, dialog textarea, .jobs-easy-apply-modal textarea, div[role="dialog"] textarea'
    );
    for (const textarea of textareas) {
      const isVis = await textarea.isVisible().catch(() => false);
      if (!isVis) continue;
      const existingVal = await textarea.inputValue().catch(() => '');
      if (existingVal && existingVal.trim().length > 0) continue;

      const labelText = await page
        .evaluate((el) => {
          const id = el.getAttribute('id') || '';
          const forLabel = id ? document.querySelector(`label[for="${id}"]`)?.textContent : '';
          const container = el.closest('div.fb-dash-form-element, div.artdeco-text-input--container');
          const label =
            forLabel ||
            container?.querySelector('label')?.textContent ||
            el.getAttribute('aria-label') ||
            el.getAttribute('placeholder') ||
            'Cover note / additional information';
          return label.replace(/\s+/g, ' ').trim();
        }, textarea)
        .catch(() => 'Why are you a strong fit for this role?');

      let answer = resolveQuestionAnswer(labelText, { jobTitle, company }).answer;
      const groqAns = await generateGroqApplicationAnswer({
        question: labelText,
        jobTitle,
        company,
      }).catch(() => null);
      if (groqAns && groqAns.trim().length > 0) {
        answer = groqAns.trim();
      }

      log(`Answering textarea "${labelText.slice(0, 45)}..."`);
      await HumanEmulation.humanType(page, textarea, answer);
      await HumanEmulation.sleep(350, 700);
    }

    // 3. Fill empty visible text, number, and tel <input> elements
    const textInputs = await page.$$(
      'dialog[open] input[type="text"], dialog[open] input[type="number"], dialog[open] input[type="tel"], dialog input[type="text"], dialog input[type="number"], dialog input[type="tel"], .jobs-easy-apply-modal input[type="text"], .jobs-easy-apply-modal input[type="number"], .jobs-easy-apply-modal input[type="tel"], div[role="dialog"] input[type="text"], div[role="dialog"] input[type="number"], div[role="dialog"] input[type="tel"]'
    );

    for (const input of textInputs) {
      const isVis = await input.isVisible().catch(() => false);
      if (!isVis) continue;
      const existingVal = await input.inputValue().catch(() => '');
      if (existingVal && existingVal.trim().length > 0) continue;

      const meta = await page
        .evaluate((el) => {
          const id = el.getAttribute('id') || '';
          const forLabel = id ? document.querySelector(`label[for="${id}"]`)?.textContent : '';
          const container = el.closest('div.fb-dash-form-element, div.artdeco-text-input--container, div');
          const label =
            forLabel ||
            container?.querySelector('label')?.textContent ||
            el.getAttribute('aria-label') ||
            el.getAttribute('placeholder') ||
            '';
          const name = el.getAttribute('name') || '';
          const type = el.getAttribute('type') || 'text';
          const role = el.getAttribute('role') || '';
          const required = (el as HTMLInputElement).required || label.includes('*');
          return {
            label: label.replace(/\s+/g, ' ').trim(),
            lowerLabel: label.toLowerCase(),
            id: id.toLowerCase(),
            name: name.toLowerCase(),
            type: type.toLowerCase(),
            required,
            isCombobox:
              role === 'combobox' ||
              id.includes('city') ||
              label.toLowerCase().includes('city') ||
              label.toLowerCase().includes('location'),
          };
        }, input)
        .catch(() => ({
          label: '',
          lowerLabel: '',
          id: '',
          name: '',
          type: 'text',
          required: false,
          isCombobox: false,
        }));

      const lbl = `${meta.lowerLabel} ${meta.id} ${meta.name}`;

      // Skip optional Photo / avatar upload text fields
      if (lbl.includes('photo') && !meta.required) {
        continue;
      }

      // Phone number
      if (lbl.includes('phone') || lbl.includes('mobile') || meta.type === 'tel') {
        const cleanPhone = (cand.phone || '7060137673').replace(/^\+91\s*/, '').replace(/\D/g, '') || '7060137673';
        await HumanEmulation.humanType(page, input, cleanPhone);
        continue;
      }

      // City / Location typeahead combobox
      if (meta.isCombobox) {
        await HumanEmulation.humanType(page, input, 'Noida, Uttar Pradesh, India');
        await HumanEmulation.sleep(750, 1200);
        await page.keyboard.press('ArrowDown').catch(() => {});
        await HumanEmulation.sleep(200, 400);
        await page.keyboard.press('Enter').catch(() => {});
        continue;
      }

      // Numeric or experience/CTC/notice questions
      const isNumericField =
        meta.type === 'number' ||
        meta.id.includes('numeric') ||
        lbl.includes('how many years') ||
        lbl.includes('years of experience') ||
        lbl.includes('years of work') ||
        lbl.includes('notice period') ||
        lbl.includes('ctc') ||
        lbl.includes('salary') ||
        lbl.includes('cgpa') ||
        lbl.includes('gpa');

      if (isNumericField) {
        let numVal = '2';
        const asksInLakhs = /\b(lpa|lakh|lakhs|lac|lacs)\b/i.test(lbl);
        const asksInFullRupees = !asksInLakhs && /\b(inr|rupees|rs\.?|per annum|annual)\b/i.test(lbl);

        if (lbl.includes('notice') || lbl.includes('days')) {
          numVal = '15';
        } else if (lbl.includes('expected') && (lbl.includes('ctc') || lbl.includes('salary') || lbl.includes('compensation'))) {
          numVal = asksInFullRupees ? '1600000' : '16';
        } else if (lbl.includes('current') && (lbl.includes('ctc') || lbl.includes('salary') || lbl.includes('compensation'))) {
          numVal = asksInFullRupees ? '1200000' : '12';
        } else if (lbl.includes('cgpa') || lbl.includes('gpa')) {
          numVal = '8';
        } else {
          numVal = '2';
        }
        await HumanEmulation.humanType(page, input, numVal);
        continue;
      }

      // Other text inputs
      if (meta.label) {
        let answer = resolveQuestionAnswer(meta.label, { jobTitle, company }).answer;
        const groqAns = await generateGroqApplicationAnswer({
          question: meta.label,
          jobTitle,
          company,
        }).catch(() => null);
        if (groqAns && groqAns.trim().length > 0 && groqAns.length <= 180) {
          answer = groqAns.trim();
        }
        await HumanEmulation.humanType(page, input, answer);
      }
    }

    // 4. Fill all <select> dropdowns inside the modal
    await page
      .evaluate((candidate) => {
        const selects = document.querySelectorAll(
          'dialog[open] select, dialog select, .jobs-easy-apply-modal select, div[role="dialog"] select'
        );
        selects.forEach((sel: any) => {
          const currentVal = (sel.value || '').trim().toLowerCase();
          if (currentVal && currentVal !== 'select an option' && currentVal !== '--' && sel.selectedIndex > 0) {
            return;
          }
          const forLabel = sel.id ? document.querySelector(`label[for="${sel.id}"]`)?.textContent : '';
          const container = sel.closest('div.fb-dash-form-element, div');
          const label = (forLabel || container?.querySelector('label')?.textContent || '').toLowerCase();
          const options = Array.from(sel.options) as HTMLOptionElement[];
          if (options.length <= 1) return;

          const pickByKeyword = (keywords: string[]) => {
            for (const kw of keywords) {
              const found = options.find(
                (o, idx) => idx > 0 && o.text.toLowerCase().includes(kw.toLowerCase())
              );
              if (found) {
                sel.value = found.value;
                sel.dispatchEvent(new Event('change', { bubbles: true }));
                return true;
              }
            }
            return false;
          };

          if (label.includes('sponsorship') || label.includes('require visa')) {
            if (pickByKeyword(['no'])) return;
          }
          if (label.includes('country') || label.includes('phone')) {
            if (pickByKeyword(['india (+91)', 'india'])) return;
          }
          if (label.includes('email')) {
            if (pickByKeyword([candidate.email || 'dixit'])) return;
          }
          if (label.includes('proficiency') || label.includes('english')) {
            if (pickByKeyword(['professional', 'native', 'fluent', 'yes'])) return;
          }
          if (pickByKeyword(['yes', 'immediate', 'bachelor', 'india'])) return;

          // Fallback to first valid non-placeholder option
          const firstValid = options.find(
            (o, idx) =>
              idx > 0 &&
              !o.disabled &&
              !o.text.toLowerCase().includes('select an option') &&
              o.value.trim() !== ''
          );
          if (firstValid) {
            sel.value = firstValid.value;
            sel.dispatchEvent(new Event('change', { bubbles: true }));
          }
        });
      }, cand)
      .catch(() => {});

    // 5. Fill all unanswered <fieldset> radio groups inside the modal
    await page
      .evaluate(() => {
        const fieldsets = document.querySelectorAll(
          'dialog[open] fieldset, dialog fieldset, .jobs-easy-apply-modal fieldset, div[role="dialog"] fieldset'
        );
        fieldsets.forEach((fs) => {
          const radios = Array.from(fs.querySelectorAll('input[type="radio"]')) as HTMLInputElement[];
          if (radios.length === 0) return;
          if (radios.some((r) => r.checked)) return; // Already answered

          const groupText = (fs.textContent || '').toLowerCase();
          const wantNo =
            groupText.includes('sponsorship') ||
            groupText.includes('require a visa') ||
            groupText.includes('criminal') ||
            groupText.includes('previously employed by');

          const targetWord = wantNo ? 'no' : 'yes';
          for (const r of radios) {
            const lbl =
              (r.closest('label')?.textContent ||
                fs.querySelector(`label[for="${r.id}"]`)?.textContent ||
                r.value ||
                '').toLowerCase().trim();
            if (lbl === targetWord || lbl.includes(targetWord)) {
              const labelEl = (r.closest('label') || fs.querySelector(`label[for="${r.id}"]`)) as HTMLElement | null;
              if (labelEl) labelEl.click();
              else r.click();
              return;
            }
          }

          // Fallback: click first option in fieldset
          const firstRadio = radios[0];
          if (firstRadio) {
            const firstLabel = (firstRadio.closest('label') ||
              fs.querySelector(`label[for="${firstRadio.id}"]`)) as HTMLElement | null;
            if (firstLabel) firstLabel.click();
            else firstRadio.click();
          }
        });
      })
      .catch(() => {});

    // 6. Check required checkboxes (excluding follow-company-checkbox)
    await page
      .evaluate(() => {
        const checkboxes = document.querySelectorAll(
          'dialog[open] input[type="checkbox"], dialog input[type="checkbox"], .jobs-easy-apply-modal input[type="checkbox"], div[role="dialog"] input[type="checkbox"]'
        );
        checkboxes.forEach((cb: any) => {
          if (cb.id === 'follow-company-checkbox') return;
          if (!cb.checked && (cb.required || checkboxes.length === 1)) {
            const labelEl = (cb.closest('label') ||
              document.querySelector(`label[for="${cb.id}"]`)) as HTMLElement | null;
            if (labelEl) labelEl.click();
            else cb.click();
          }
        });
      })
      .catch(() => {});
  }

  /**
   * Enforces a mandatory ~2-minute (120s to 138s with organic random jitter) cooldown gap
   * between every LinkedIn Easy Apply submission to prevent velocity/bot detection.
   * Checks `agentState.isPaused()` every 1 second for immediate stop responsiveness and performs
   * subtle human mouse/scroll gestures during the cooldown.
   */
  private static async waitTwoMinutesBetweenApplications(
    page: Page,
    log: (msg: string) => void
  ): Promise<void> {
    const totalSeconds = HumanEmulation.randomBetween(120, 138);
    log(
      `⏳ Anti-Bot Cooldown: Waiting ${Math.floor(totalSeconds / 60)}m ${totalSeconds % 60}s (${totalSeconds}s) before next LinkedIn application to prevent bot activity detection...`
    );

    for (let elapsed = 0; elapsed < totalSeconds; elapsed++) {
      if (agentState.isPaused()) {
        log('⏸️ Cooldown interrupted because agent was paused/stopped by user.');
        return;
      }

      // Halfway progress update
      if (elapsed === 60) {
        log(`⏳ Anti-Bot Cooldown: ${totalSeconds - elapsed}s remaining before next LinkedIn application...`);
      }

      // Every ~30 seconds, do a subtle human mouse movement or small scroll so the tab stays naturally active
      if (elapsed > 0 && elapsed % 30 === 0) {
        await HumanEmulation.jiggleMouse(page);
      }

      await new Promise((r) => setTimeout(r, 1000));
    }

    log('✅ 2-minute anti-bot cooldown complete. Proceeding to next LinkedIn job...');
  }

  /**
   * Circuit breaker that checks if LinkedIn is showing any security verification, CAPTCHA,
   * or unusual-activity warning. If detected, pauses the agent immediately to protect the account.
   */
  private static async detectBotOrSecurityChallenge(
    page: Page,
    log: (msg: string) => void
  ): Promise<boolean> {
    try {
      const url = page.url().toLowerCase();
      if (
        url.includes('/checkpoint/challenge') ||
        url.includes('/uas/consumer-email-challenge') ||
        url.includes('captcha')
      ) {
        log(
          '⚠️ LinkedIn security verification screen detected! Immediately pausing agent to protect your account.'
        );
        agentState.pause();
        return true;
      }

      const hasChallengeText = await page
        .evaluate(() => {
          const text = (document.body?.innerText || '').toLowerCase();
          return (
            text.includes("let's do a quick security check") ||
            text.includes('unusual activity') ||
            text.includes('security verification') ||
            text.includes('verify you are a human')
          );
        })
        .catch(() => false);

      if (hasChallengeText) {
        log(
          '⚠️ LinkedIn security check prompt detected on page! Immediately pausing agent to protect your account.'
        );
        agentState.pause();
        return true;
      }

      return false;
    } catch {
      return false;
    }
  }

  /**
   * Fixes inline validation errors inside LinkedIn's Easy Apply modal (e.g., whole integer required,
   * decimal rejected, or required field missed).
   */
  private static async fixEasyApplyValidationErrors(page: Page, cand: any): Promise<void> {
    await page
      .evaluate((candidate) => {
        const inputs = document.querySelectorAll(
          'dialog[open] input[type="text"], dialog[open] input[type="number"], .jobs-easy-apply-modal input[type="text"], .jobs-easy-apply-modal input[type="number"]'
        );
        inputs.forEach((inp: any) => {
          const val = (inp.value || '').trim();
          const forLabel = inp.id ? document.querySelector(`label[for="${inp.id}"]`)?.textContent || '' : '';
          if (forLabel.toLowerCase().includes('photo')) return;
          if (!val || /^\d+\.\d+$/.test(val)) {
            inp.value = String(Math.round(candidate.experienceYears || 2));
            inp.dispatchEvent(new Event('input', { bubbles: true }));
            inp.dispatchEvent(new Event('change', { bubbles: true }));
          }
        });
      }, cand)
      .catch(() => {});
  }

  private static async recordApplicationInDb(data: {
    title: string;
    company: string;
    location?: string;
    jobUrl: string;
    platform: 'LINKEDIN' | 'INSTAHYRE';
  }) {
    try {
      const profile = await prisma.profile.findFirst({
        include: { user: true },
      });
      if (!profile) return;

      const job = await prisma.job.upsert({
        where: { canonicalUrl: data.jobUrl },
        create: {
          canonicalUrl: data.jobUrl,
          title: data.title,
          company: data.company,
          location: data.location || 'India',
          description: `Live job applied on ${data.platform} via Saarthi autonomous runner.`,
          sources: {
            create: {
              sourceName: data.platform.toLowerCase(),
              sourceUrl: data.jobUrl,
              externalId: `live_${Date.now()}`,
            },
          },
        },
        update: {},
      });

      const app = await prisma.application.upsert({
        where: {
          userId_jobId: {
            userId: profile.userId,
            jobId: job.id,
          },
        },
        create: {
          userId: profile.userId,
          jobId: job.id,
          status: 'APPLIED',
          appliedAt: new Date(),
          submissionMethod: 'AUTONOMOUS',
          notes: `Applied live on ${data.platform} via Saarthi Autonomous Live Runner.`,
        },
        update: {
          status: 'APPLIED',
          appliedAt: new Date(),
          submissionMethod: 'AUTONOMOUS',
        },
      });

      await prisma.applicationEvent.create({
        data: {
          applicationId: app.id,
          eventType: 'LIVE_SUBMITTED',
          description: `Successfully applied to ${data.company} (${data.title}) on ${data.platform}`,
          actor: 'AGENT',
        },
      });
    } catch (e: any) {
      console.warn('[LinkedInRunner] DB recording warning:', e.message);
    }
  }
}

// ──────────────────────────────────────────────────────────────────────────
// Tier-1 Non-Easy-Apply Tracker (static methods, no f_AL=true)
// ──────────────────────────────────────────────────────────────────────────

export const TIER1_TARGET_QUERIES: string[] = [
  '("C++" OR "Software Engineer" OR "MTS" OR "SDE") AND ("Siemens" OR "Siemens EDA" OR "Synopsys" OR "Cadence" OR "NXP" OR "STMicroelectronics" OR "Qualcomm" OR "NVIDIA" OR "Texas Instruments" OR "TI" OR "AMD" OR "Intel" OR "ARM" OR "Broadcom" OR "Ansys" OR "Cisco" OR "Amazon") NOT ("Senior" OR "Sr" OR "Lead" OR "Staff" OR "Principal" OR "Manager")',
  '("Amazon" OR "Amazon SDE") AND ("SDE" OR "Software Development Engineer" OR "Software Engineer") NOT ("Senior" OR "Sr" OR "Lead" OR "Staff" OR "Principal" OR "Manager")',
  '("Siemens" OR "Siemens EDA") AND ("Software Engineer" OR "C++" OR "System Software" OR "R&D") NOT ("Senior" OR "Sr" OR "Lead" OR "Staff" OR "Principal" OR "Manager")',
  '("Qualcomm" OR "NVIDIA" OR "NXP" OR "Texas Instruments" OR "Synopsys" OR "Cisco") AND ("Embedded" OR "System Software" OR "Modem Software" OR "GPU Software" OR "Linux Kernel" OR "Firmware" OR "Device Drivers" OR "EDA" OR "Networking") NOT ("Senior" OR "Sr" OR "Lead" OR "Staff" OR "Principal" OR "Manager")',
  '("C++" OR "C" OR "System Software") AND ("Member of Technical Staff" OR "MTS" OR "Software Engineer" OR "R&D Engineer") NOT ("Senior" OR "Sr" OR "Lead" OR "Staff" OR "Principal" OR "Manager" OR "Director")',
  'Embedded Firmware Engineer',
  'C++ Software Engineer',
];

async function recordTrackedJobInDb(data: {
  title: string;
  company: string;
  location?: string;
  jobUrl: string;
}) {
  try {
    const profile = await prisma.profile.findFirst({ include: { user: true } });
    if (!profile) return;

    const job = await prisma.job.upsert({
      where: { canonicalUrl: data.jobUrl },
      create: {
        canonicalUrl: data.jobUrl,
        title: data.title,
        company: data.company,
        location: data.location || 'India',
        description: `Tier-1 external direct-apply role discovered via Saarthi LinkedIn tracker.`,
        sources: {
          create: {
            sourceName: 'linkedin_tracked',
            sourceUrl: data.jobUrl,
            externalId: `tracked_${Date.now()}`,
          },
        },
      },
      update: {},
    });

    await prisma.application.upsert({
      where: { userId_jobId: { userId: profile.userId, jobId: job.id } },
      create: {
        userId: profile.userId,
        jobId: job.id,
        status: 'TRACKED',
        submissionMethod: 'EXTERNAL_DIRECT',
        notes: `Tracked Tier-1 direct-apply opportunity. Must apply manually on company careers page.`,
      },
      update: {},
    });
  } catch (e: any) {
    console.warn('[LinkedInRunner] Tracked DB warning:', e.message);
  }
}

export async function trackTier1ExternalOpportunities(
  page: Page,
  log: (msg: string) => void
): Promise<number> {
  log('📌 Starting Tier-1 External Opportunities Tracker (non-Easy Apply)...');
  let newlyTracked = 0;

  for (let qIdx = 0; qIdx < TIER1_TARGET_QUERIES.length; qIdx++) {
    if (agentState.isPaused()) {
      log('Agent paused — stopping Tier-1 tracker.');
      break;
    }
    const query = TIER1_TARGET_QUERIES[qIdx]!;
    // No f_AL=true → captures both Easy Apply AND direct-apply company postings
    const searchUrl = `https://www.linkedin.com/jobs/search/?keywords=${encodeURIComponent(query)}&location=India&f_TPR=r604800`;
    log(`[Tier-1 ${qIdx + 1}/${TIER1_TARGET_QUERIES.length}] Searching: "${query.slice(0, 60)}..."`);

    await page.goto(searchUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(4000);

    // Wait for either SDUI cards or classic scaffold list
    await page
      .waitForSelector(
        '[componentkey*="job-card-component-ref-"], div[role="button"]:has(button[aria-label^="Dismiss "]), li.scaffold-layout__list-item, li.jobs-search-results__list-item, div.job-card-container, div[data-job-id]',
        { timeout: 12000 }
      )
      .catch(() => {});

    // Extract all candidate job cards directly from DOM
    const extractedJobs = await page.evaluate(() => {
      const list: Array<{ title: string; company: string; location: string; jobUrl: string }> = [];
      const seenIds = new Set<string>();

      // Strategy A: 2026 LinkedIn SDUI Cards
      const sduiCards = Array.from(document.querySelectorAll('[componentkey*="job-card-component-ref-"]'));
      for (const card of sduiCards) {
        const componentKey = card.getAttribute('componentkey') || '';
        const match = componentKey.match(/job-card-component-ref-(\d+)/);
        const jobId = match ? match[1] : '';
        if (!jobId || seenIds.has(jobId)) continue;
        seenIds.add(jobId);

        const el = card as HTMLElement;
        const text = el.innerText || el.textContent || '';
        const rawLines = text
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean);

        const cleanedLines: string[] = [];
        for (const line of rawLines) {
          if (
            /^(viewed|applied|verified job|promoted|easy apply|\d+ connections?|posted|repost)/i.test(line) ||
            /^\d+\s*(day|week|month|hour|minute)s?\s*ago/i.test(line)
          ) {
            continue;
          }
          const clean = line.replace(/\s*\([^)]*verified[^)]*\)/i, '').trim();
          if (clean && !cleanedLines.includes(clean)) {
            cleanedLines.push(clean);
          }
        }

        const title = cleanedLines[0] || '';
        const company = cleanedLines[1] || '';
        const location = cleanedLines[2] || 'India';
        const jobUrl = `https://www.linkedin.com/jobs/view/${jobId}/`;

        if (title && company) {
          list.push({ title, company, location, jobUrl });
        }
      }

      // Strategy B: Classic LinkedIn card elements
      if (list.length === 0) {
        const classicCards = Array.from(
          document.querySelectorAll(
            'div[role="button"]:has(button[aria-label^="Dismiss "]), li.scaffold-layout__list-item, li.jobs-search-results__list-item, div.job-card-container, div[data-job-id]'
          )
        );

        for (const card of classicCards) {
          const link = card.querySelector('a[href*="/jobs/view/"]') as HTMLAnchorElement | null;
          const cardId = card.getAttribute('data-job-id') || '';
          const linkMatch = link?.href.match(/\/jobs\/view\/(\d+)/) || link?.href.match(/currentJobId=(\d+)/);
          const jobId = cardId || (linkMatch ? linkMatch[1] : '');

          if (jobId && seenIds.has(jobId)) continue;
          if (jobId) seenIds.add(jobId);

          const titleEl = card.querySelector('.job-card-list__title, .artdeco-entity-lockup__title, strong') || link;
          const compEl = card.querySelector(
            '.job-card-container__primary-description, .artdeco-entity-lockup__subtitle, .job-card-container__company-name'
          );
          const locEl = card.querySelector(
            '.job-card-container__metadata-item, .artdeco-entity-lockup__caption'
          );

          const title = (titleEl?.textContent || '').replace(/\s+/g, ' ').trim();
          const company = (compEl?.textContent || '').replace(/\s+/g, ' ').trim();
          const location = (locEl?.textContent || '').trim().split('·')[0]?.trim() || 'India';
          const jobUrl = jobId ? `https://www.linkedin.com/jobs/view/${jobId}/` : link?.href.split('?')[0] || '';

          if (title && company && jobUrl) {
            list.push({ title, company, location, jobUrl });
          }
        }
      }

      return list;
    });

    log(`Found ${extractedJobs.length} job card(s) for Tier-1 query ${qIdx + 1}.`);

    for (const job of extractedJobs) {
      if (agentState.isPaused()) break;

      // Skip senior/lead roles
      if (
        /\b(senior|sr\.?|staff|principal|lead|manager|director|vp|head|architect|chief|cto|ceo)\b/i.test(
          job.title
        )
      ) {
        continue;
      }

      try {
        await recordTrackedJobInDb({
          title: job.title,
          company: job.company,
          location: job.location,
          jobUrl: job.jobUrl,
        });
        newlyTracked++;
        log(`📌 Tracked: ${job.title} @ ${job.company}`);
      } catch (err: any) {
        log(`Tier-1 card error: ${err.message}`);
      }
    }

    await page.waitForTimeout(2500);
  }

  log(`📌 Tier-1 tracker done. Tracked ${newlyTracked} new roles.`);
  return newlyTracked;
}
