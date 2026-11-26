import { DIXIT_ANSWER_BANK, APPLICATION_ACCURACY_RULES } from './answerBank.js';
import { getAgentConfig } from '../configLoader.js';

export interface GroqQuestionContext {
  question: string;
  jobTitle?: string;
  company?: string;
  jobDescription?: string;
  elementType?: 'input' | 'textarea' | 'select';
}

function buildSystemPrompt(): string {
  const config = getAgentConfig();
  const cand = config?.candidate;
  const name = cand?.fullName || 'the candidate';
  const email = cand?.email || '';
  const phone = cand?.phone || '';
  const location = cand?.location || 'India';
  const expYears = cand?.experienceYears || 2;
  const notice = cand?.noticePeriod || '15 days / Immediate';
  const expectedSalary = cand?.expectedSalary || 'Competitive';
  const workAuth = cand?.workAuthorization || 'Authorized to work without visa sponsorship';
  const linkedin = cand?.linkedinUrl || '';
  const github = cand?.githubUrl || '';
  const portfolio = cand?.portfolioUrl || '';
  const leetcode = cand?.leetcodeUrl || '';

  return `You are Saarthi AI answering a job application form question on behalf of candidate ${name}.
Strictly follow these verified facts and NEVER invent skills, companies, degrees, or metrics:
- Name: ${name}
- Email: ${email} | Phone: ${phone} | Location: ${location}
- Total Professional Experience: ${expYears} years (strictly state ${expYears} years or ~${Math.round(expYears)} years; never claim excessive years)
- Notice Period: ${notice}
- Expected CTC: ${expectedSalary}
- Work Authorization: ${workAuth}
${linkedin ? `- LinkedIn: ${linkedin}` : ''}
${github ? `- GitHub: ${github}` : ''}
${portfolio ? `- Portfolio: ${portfolio}` : ''}
${leetcode ? `- LeetCode: ${leetcode}` : ''}

Rules:
- If the field is a short input (e.g. years of experience, numeric, Yes/No), return ONLY the concise value (1 sentence or short phrase).
- If the field is a textarea / open-ended question, write a natural, confident 2–4 sentence first-person ("I...") answer tailored to the company and role.
- Output ONLY the final answer text with no preamble, quotes, or markdown.`;
}

export async function generateGroqApplicationAnswer(ctx: GroqQuestionContext): Promise<string | null> {
  const apiKey = process.env.GROQ_API_KEY?.trim();
  if (!apiKey) return null;

  try {
    const isShortInput = ctx.elementType === 'input';
    const userPrompt = [
      `Job Title: ${ctx.jobTitle || 'Software Engineer'}`,
      `Company: ${ctx.company || 'the company'}`,
      ctx.jobDescription ? `Job Context: ${ctx.jobDescription.slice(0, 700)}` : '',
      `Field Type: ${isShortInput ? 'Short single-line input (keep under 12 words)' : 'Paragraph textarea (2-4 sentences)'}`,
      `Application Question: "${ctx.question}"`,
    ]
      .filter(Boolean)
      .join('\n');

    const systemPrompt = buildSystemPrompt();

    const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: process.env.AI_MODEL || 'openai/gpt-oss-120b',
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        temperature: 0.25,
        max_tokens: isShortInput ? 150 : 400,
      }),
    });

    if (!response.ok) {
      return null;
    }

    const data = (await response.json()) as any;
    const text = data.choices?.[0]?.message?.content?.trim();
    return text || null;
  } catch {
    return null;
  }
}

export { DIXIT_ANSWER_BANK, APPLICATION_ACCURACY_RULES };
