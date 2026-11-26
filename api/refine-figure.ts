import type { IncomingMessage, ServerResponse } from 'http';
import { GoogleGenAI, Type } from '@google/genai';

function sendJson(res: ServerResponse, status: number, payload: unknown) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(payload));
}

async function readJsonBody<T>(req: IncomingMessage & { body?: unknown }): Promise<T | null> {
  if (req.body && typeof req.body === 'object') {
    return req.body as T;
  }
  if (typeof req.body === 'string') {
    try {
      return JSON.parse(req.body) as T;
    } catch {
      return null;
    }
  }
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function parseModelJson<T>(raw: string): T | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    const fenced = trimmed
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
    try {
      return JSON.parse(fenced) as T;
    } catch {
      const firstBrace = fenced.indexOf('{');
      const lastBrace = fenced.lastIndexOf('}');
      if (firstBrace !== -1 && lastBrace > firstBrace) {
        try {
          return JSON.parse(fenced.slice(firstBrace, lastBrace + 1)) as T;
        } catch {
          return null;
        }
      }
      return null;
    }
  }
}

function sanitizeSvgMarkup(raw: string): string {
  const match = raw.match(/<svg[\s\S]*?<\/svg>/i);
  if (!match) return '';
  let svg = match[0]
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<foreignObject[\s\S]*?<\/foreignObject>/gi, '')
    .replace(/<image\b[^>]*\/?>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/javascript:/gi, '');

  if (!/xmlns\s*=\s*["']http:\/\/www\.w3\.org\/2000\/svg["']/i.test(svg)) {
    svg = svg.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  }
  return svg.trim();
}

const refineFigureSchema = {
  type: Type.OBJECT,
  properties: {
    svg: { type: Type.STRING },
    detectedCaption: { type: Type.STRING },
  },
  required: ['svg', 'detectedCaption'],
};

export default async function handler(
  req: IncomingMessage & { body?: unknown },
  res: ServerResponse
) {
  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed. Use POST.' });
  }

  try {
    if (!process.env.GEMINI_API_KEY) {
      return sendJson(res, 500, {
        error: 'GEMINI_API_KEY is not configured. Please add it to your environment variables.',
      });
    }

    const body = await readJsonBody<{
      imageDataUrl?: string;
      caption?: string;
      targetWidth?: number;
      targetHeight?: number;
    }>(req);
    const imageDataUrl = body?.imageDataUrl;
    const caption = body?.caption;
    const targetWidth = body?.targetWidth;
    const targetHeight = body?.targetHeight;

    if (!imageDataUrl || typeof imageDataUrl !== 'string') {
      return sendJson(res, 400, { error: 'Missing figure image data.' });
    }

    const mimeMatch = imageDataUrl.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,/);
    const mimeType = mimeMatch ? mimeMatch[1] : 'image/png';
    const cleanBase64 = imageDataUrl.includes(',')
      ? imageDataUrl.split(',')[1]
      : imageDataUrl;

    let viewBoxRule =
      '4. Set a clean viewBox (typically 420x300 to 680x480) matching the exact proportions/aspect ratio of the input image with at least 24px padding around all strokes and text labels so nothing is clipped.';
    if (
      typeof targetWidth === 'number' &&
      typeof targetHeight === 'number' &&
      targetWidth > 20 &&
      targetHeight > 20
    ) {
      const aspect = targetWidth / targetHeight;
      const vbW = aspect >= 1 ? 560 : Math.max(220, Math.round(560 * aspect));
      const vbH = aspect >= 1 ? Math.max(180, Math.round(560 / aspect)) : 560;
      viewBoxRule = `4. Preserve the EXACT aspect ratio of the input figure: use viewBox="0 0 ${vbW} ${vbH}" width="${vbW}" height="${vbH}" with balanced padding so the refined diagram matches the original figure's shape and proportions without stretching.`;
    }

    const systemInstruction = [
      'You are an expert technical textbook illustrator and scientific vector draftsman.',
      'Your task is to redraw a cropped hand-drawn Maths, Physics, Chemistry, Biology, or exam-paper figure into a crisp, clean, publication-grade SVG diagram.',
      'STRICT ACCURACY RULES:',
      '1. Faithfully preserve EVERY geometric shape, angle, curve, arrow, circuit symbol, ray, axis, apparatus part, vertex label, measurement, number, equation, and text label shown in the hand-drawn sketch.',
      '2. Preserve all labels in their exact original script and language (English, Gujarati, Hindi Devanagari, Sanskrit) — NEVER translate labels.',
      '3. Use a pure white background: include <rect x="0" y="0" width="100%" height="100%" fill="#FFFFFF" /> as the first element inside <svg>.',
      viewBoxRule,
      '5. Use crisp uniform strokes (stroke="#18181B", stroke-width="2", stroke-linecap="round", stroke-linejoin="round"), true geometric primitives (<line>, <polygon>, <circle>, <ellipse>, <path>, <rect>), dashed auxiliary/hidden lines (stroke-dasharray="5,4"), right-angle square markers where drawn, and clean <marker id="arrow" ...> arrowheads where arrows appear.',
      '6. Place text labels (<text>) cleanly with font-family="Plus Jakarta Sans, Noto Sans Gujarati, Noto Sans Devanagari, sans-serif", font-size="15" to "18", fill="#18181B", and clear spacing so labels never overlap lines or shapes.',
      '7. Do NOT use <script>, <foreignObject>, <image>, or external URLs.',
    ].join('\n');

    const ai = new GoogleGenAI({
      apiKey: process.env.GEMINI_API_KEY,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });

    const response = await ai.models.generateContent({
      model: 'gemini-4-hydrogen',
      contents: {
        parts: [
          {
            inlineData: {
              mimeType,
              data: cleanBase64,
            },
          },
          {
            text: caption?.trim()
              ? `Redraw this hand-drawn figure (context caption: "${caption.trim()}") into a crisp, textbook-quality SVG diagram with all labels preserved accurately.`
              : 'Redraw this hand-drawn figure into a crisp, textbook-quality SVG diagram with all shapes, lines, arrows, and labels preserved accurately.',
          },
        ],
      },
      config: {
        systemInstruction,
        responseMimeType: 'application/json',
        responseSchema: refineFigureSchema,
      },
    });

    const rawText = (response.text ?? '').trim();
    if (!rawText) {
      return sendJson(res, 502, { error: 'Empty diagram refinement response.' });
    }

    const parsed = parseModelJson<{
      svg?: string;
      detectedCaption?: string;
    }>(rawText);

    if (!parsed) {
      console.error('Non-JSON refine-figure response:', rawText.slice(0, 300));
      return sendJson(res, 502, {
        error: 'Diagram refinement returned an unexpected response format. Please try again.',
      });
    }

    const cleanSvg = sanitizeSvgMarkup(String(parsed.svg || ''));
    if (!cleanSvg) {
      return sendJson(res, 422, {
        error: 'Could not construct a valid vector diagram for this figure.',
      });
    }

    return sendJson(res, 200, {
      svg: cleanSvg,
      detectedCaption: String(parsed.detectedCaption || '').trim(),
    });
  } catch (error: unknown) {
    console.error('Refine figure error:', error);
    const errObj = error as { status?: number; message?: string };
    const status =
      typeof errObj?.status === 'number' && errObj.status >= 400 ? errObj.status : 500;
    return sendJson(res, status, {
      error: errObj?.message || 'Failed to refine figure diagram.',
    });
  }
}
