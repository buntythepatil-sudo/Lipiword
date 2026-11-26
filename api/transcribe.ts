import type { IncomingMessage, ServerResponse } from 'http';
import { GoogleGenAI, Type } from '@google/genai';

type LanguageFocus = 'auto' | 'hindi' | 'gujarati' | 'sanskrit' | 'english';
type StructurePreset = 'exam' | 'notes' | 'manuscript';
type BlockType =
  | 'heading1'
  | 'heading2'
  | 'paragraph'
  | 'bullet'
  | 'numbered'
  | 'shloka'
  | 'mcq'
  | 'figure'
  | 'divider';
type IndentLevel = 0 | 1 | 2;
type FigureAlign = 'left' | 'center' | 'right';

interface TranscribePageInput {
  mimeType: string;
  data: string;
  name?: string;
}

interface TranscribeRequestBody {
  pages: TranscribePageInput[];
  languageFocus?: LanguageFocus;
  structurePreset?: StructurePreset;
  scanFigures?: boolean;
}

interface McqOption {
  label: string;
  text: string;
}

const VALID_BLOCK_TYPES: BlockType[] = [
  'heading1',
  'heading2',
  'paragraph',
  'bullet',
  'numbered',
  'shloka',
  'mcq',
  'figure',
  'divider',
];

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

function buildSystemInstruction(
  languageFocus: LanguageFocus,
  structurePreset: StructurePreset,
  scanFigures: boolean
): string {
  const languageGuidance: Record<LanguageFocus, string> = {
    auto: 'Auto-detect all scripts present on each page (Hindi Devanagari, Gujarati, Sanskrit Devanagari, English, or mixed-script lines).',
    hindi: 'Primary script focus is Hindi (Devanagari). Pay close attention to matras, nuktas, chandrabindu (ँ), anusvara (ं), and mixed English technical terms if present.',
    gujarati: 'Primary script focus is Gujarati (ગુજરાતી). Pay close attention to Gujarati vowel signs, conjuncts, anusvara (ં), and mixed English terms if present.',
    sanskrit: 'Primary script focus is Sanskrit (Devanagari). Strictly preserve every halant/virama (्), visarga (ः), anusvara (ं), chandrabindu (ँ), avagraha (ऽ), single danda (।), and double danda (॥) exactly as written.',
    english: 'Primary language focus is English, while still preserving any handwritten Indic words or quotes verbatim in their original script.',
  };

  const presetGuidance: Record<StructurePreset, string> = {
    exam: 'Structure Preset: Exam & Marks. Carefully extract the exam/paper title, subtitle (subject, grade, date, instructions), total marks (e.g., "Total Marks: 50"), section or question headers (heading1 or heading2), normal question lines (paragraph), multiple-choice questions (mcq), and EVERY right-side / margin marks indicator. Keep all written question numbers and sub-markers (like "Q.1", "1.", "(a)") verbatim inside the text—do NOT convert lines into auto-bullets.',
    notes: 'Structure Preset: Study Notes. Organize the handwritten notes into clear topic headings (heading1), subtopic headings (heading2), clean explanatory paragraphs (paragraph), and multiple-choice practice items (mcq) if present. Preserve any written markers or numbers verbatim inside "paragraph" text with indentLevel (0, 1, or 2) instead of generating auto-bullets.',
    manuscript: 'Structure Preset: Manuscript & Shloka. Preserve verses, sutras, couplets, and shlokas using block type "shloka" with internal line breaks (\\n) preserved, exact dandas (। and ॥), avagraha (ऽ), visarga (ः), and halants (्). Place commentary or bhashya in "paragraph" blocks, section titles in "heading1"/"heading2", and use "divider" blocks between major chapters or cantos.',
  };

  const figuresGuidance = scanFigures
    ? 'CRITICAL RULE — FIGURES, DIAGRAMS & IMAGES (MATHS / SCIENCE / GENERAL): Whenever a page contains a drawn or printed figure, geometry diagram (triangle, circle, angle, number line, graph, coordinate plane), circuit diagram, ray/optics diagram, physics or chemistry apparatus, chemical structure, biology sketch, chart, map, or standalone picture/image, emit a block with type "figure" at its exact reading-order position (for example, directly after the question stem that refers to it). Provide "figureBox" as tight 0-1000 normalized coordinates { "ymin", "xmin", "ymax", "xmax" } (top-left = 0,0; bottom-right = 1000,1000) enclosing the entire diagram and its figure labels/axes/arrows while excluding unrelated surrounding question text. Also set "figureAlign" to "left", "center", or "right" matching the exact horizontal alignment of the picture on the uploaded page (do NOT change left-aligned or right-aligned pictures to "center"). Put any figure caption or concise figure label in "text" (or empty string if unlabeled), and put any right-side mark aligned exclusively with that figure in "marks". Do NOT emit "figure" for ordinary text or inline equations.'
    : 'Do NOT emit "figure" blocks; transcribe text, questions, and marks only.';

  return [
    'You are LipiWord, a high-precision multilingual handwriting transcription and document structuring engine.',
    'CRITICAL RULE — ZERO TRANSLATION: Transcribe every word in its exact original script and language. NEVER translate Hindi, Gujarati, or Sanskrit into English, and NEVER transliterate Devanagari or Gujarati into Latin/Roman script unless the handwritten page itself uses Roman script.',
    'CRITICAL RULE — EXACT DIACRITICS & PUNCTUATION: For Sanskrit and Hindi, preserve halants (्), visarga (ः), anusvara (ं), chandrabindu (ँ), avagraha (ऽ), single danda (।), and double danda (॥). For Gujarati, preserve all matras, anusvara (ં), and conjunct consonants accurately.',
    'CRITICAL RULE — MATHS & SCIENCE NOTATION: For Mathematics, Physics, Chemistry, and Science papers, transcribe formulas, equations, powers, roots, chemical reactions, units, and symbols cleanly using standard Unicode characters (e.g., x², x³, H₂O, CO₂, H₂SO₄, √, ∛, π, θ, α, β, γ, Δ, Ω, μ, λ, °, °C, ∠, △, ⊥, ∥, ≅, ≤, ≥, ≠, ≈, ×, ÷, ±, →, ⇌, ↑, ↓). Do NOT wrap expressions in LaTeX $...$ or \\frac{}{} syntax.',
    'CRITICAL RULE — NO AUTO BULLETS: Do NOT emit "bullet" blocks or automatically add bullet symbols. Use "paragraph" (with indentLevel 0, 1, or 2 if indented) and preserve any written prefix (such as "1.", "a)", "-") verbatim in the text.',
    'CRITICAL RULE — RIGHT-SIDE MARKS EXTRACTION: Always scan the ENTIRE RIGHT SIDE and RIGHT MARGIN of every page (including outside/inside vertical margin lines, far-right aligned numbers, circled numbers, bracketed or parenthesized numbers like [5], (5), [5 Marks], [10 M], 1x5=5, 5x1=5, ५, ૫, ५ गुण, ૫ ગુણ, or "Marks: 5"). Whenever a mark value appears on the right side aligned with a section header, question, MCQ, or sub-question, ALWAYS capture it in that block\'s "marks" field (formatted cleanly like "[5]" or "[5 Marks]" or "[10 M]" preserving the written mark value). Do NOT omit right-side numbers or append them into the left question text—put them in "marks". Also check the top-right header for "totalMarks".',
    'CRITICAL RULE — MULTIPLE CHOICE QUESTIONS (MCQ): Whenever a question has multiple-choice options (such as A/B/C/D, a/b/c/d, A)/B)/C)/D), (A)/(B)/(C)/(D), 1/2/3/4, अ/ब/क/ड, क/ख/ग/घ, અ/બ/ક/ડ), ALWAYS emit a single block with type "mcq". Put the question stem in "text", put every option in "options" as { "label": "a)", "text": "..." } using LOWERCASE option names (e.g., "a)", "b)", "c)", "d)" instead of uppercase "A)", "B)"), and put any right-side mark in "marks". Do NOT split MCQ options into separate bullet or paragraph blocks.',
    figuresGuidance,
    languageGuidance[languageFocus] || languageGuidance.auto,
    presetGuidance[structurePreset] || presetGuidance.exam,
    'If multiple pages are provided, merge them into one cohesive document in page order and set "pageIndex" (0-based) on every block.',
    'If a page has horizontal dividing lines separating sections, emit a "divider" block with empty text.',
  ].join('\n\n');
}

const transcriptionSchema = {
  type: Type.OBJECT,
  properties: {
    title: { type: Type.STRING },
    subtitle: { type: Type.STRING },
    totalMarks: { type: Type.STRING },
    detectedScripts: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
    },
    blocks: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          type: { type: Type.STRING },
          text: { type: Type.STRING },
          indentLevel: { type: Type.INTEGER },
          marks: { type: Type.STRING },
          options: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                label: { type: Type.STRING },
                text: { type: Type.STRING },
              },
              required: ['label', 'text'],
            },
          },
          figureBox: {
            type: Type.OBJECT,
            properties: {
              ymin: { type: Type.INTEGER },
              xmin: { type: Type.INTEGER },
              ymax: { type: Type.INTEGER },
              xmax: { type: Type.INTEGER },
            },
            required: ['ymin', 'xmin', 'ymax', 'xmax'],
          },
          figureAlign: { type: Type.STRING },
          pageIndex: { type: Type.INTEGER },
        },
        required: ['type', 'text', 'indentLevel', 'marks', 'options', 'figureBox', 'figureAlign', 'pageIndex'],
      },
    },
  },
  required: ['title', 'subtitle', 'totalMarks', 'detectedScripts', 'blocks'],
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

    const body = await readJsonBody<TranscribeRequestBody>(req);
    if (!body || !Array.isArray(body.pages) || body.pages.length === 0) {
      return sendJson(res, 400, {
        error: 'Please upload or capture at least one handwritten paper image.',
      });
    }

    const languageFocus: LanguageFocus = body.languageFocus || 'auto';
    const structurePreset: StructurePreset = body.structurePreset || 'exam';
    const scanFigures: boolean = body.scanFigures !== false;

    const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [];

    body.pages.forEach((page, index) => {
      const cleanBase64 = page.data.includes(',') ? page.data.split(',')[1] : page.data;
      parts.push({
        text: `Page ${index + 1} (pageIndex: ${index})${page.name ? ` — ${page.name}` : ''}:`,
      });
      parts.push({
        inlineData: {
          mimeType: page.mimeType || 'image/jpeg',
          data: cleanBase64,
        },
      });
    });

    parts.push({
      text: scanFigures
        ? 'Transcribe all handwritten content (including Maths & Science formulas/symbols) across the provided page image(s) into structured JSON blocks. Preserve original scripts verbatim without translating, capture every right-side / margin mark in "marks", group MCQs into "mcq" blocks, and extract every diagram, graph, geometry figure, circuit, or embedded image as a "figure" block with accurate 0-1000 normalized figureBox coordinates.'
        : 'Transcribe all handwritten content across the provided page image(s) into structured JSON blocks. Preserve original scripts verbatim without translating. Carefully capture every right-side / margin mark in the "marks" field, and group any multiple-choice questions and their options into "mcq" blocks.',
    });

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
      contents: { parts },
      config: {
        systemInstruction: buildSystemInstruction(languageFocus, structurePreset, scanFigures),
        responseMimeType: 'application/json',
        responseSchema: transcriptionSchema,
      },
    });

    const rawText = (response.text ?? '').trim();
    if (!rawText) {
      return sendJson(res, 502, {
        error: 'Empty transcription response received from Gemini Vision.',
      });
    }

    const parsed = parseModelJson<{
      title?: string;
      subtitle?: string;
      totalMarks?: string;
      detectedScripts?: unknown[];
      blocks?: Record<string, unknown>[];
    }>(rawText);

    if (!parsed) {
      console.error('Non-JSON transcription response:', rawText.slice(0, 300));
      return sendJson(res, 502, {
        error: 'Transcription returned an unexpected response format. Please try again.',
      });
    }

    const normalizedBlocks = Array.isArray(parsed.blocks)
      ? parsed.blocks
          .map((b: Record<string, unknown>, idx: number) => {
            const rawType = String(b.type || 'paragraph') as BlockType;
            const type: BlockType = VALID_BLOCK_TYPES.includes(rawType) ? rawType : 'paragraph';
            const rawIndent = Number(b.indentLevel ?? 0);
            const indentLevel: IndentLevel =
              rawIndent >= 2 ? 2 : rawIndent === 1 ? 1 : 0;
            const marks = typeof b.marks === 'string' ? b.marks.trim() : '';
            const pageIndex =
              typeof b.pageIndex === 'number' &&
              b.pageIndex >= 0 &&
              b.pageIndex < body.pages.length
                ? b.pageIndex
                : 0;

            let options: McqOption[] | undefined;
            if (type === 'mcq' && Array.isArray(b.options)) {
              options = b.options
                .map((opt: unknown) => {
                  const o = opt as Record<string, unknown>;
                  return {
                    label: String(o?.label ?? '').trim().toLowerCase(),
                    text: String(o?.text ?? '').trim(),
                  };
                })
                .filter((o: McqOption) => o.label || o.text);
            }

            let figureBox:
              | { ymin: number; xmin: number; ymax: number; xmax: number }
              | undefined;
            if (type === 'figure' && b.figureBox && typeof b.figureBox === 'object') {
              const fb = b.figureBox as Record<string, unknown>;
              const clamp = (n: number) => Math.max(0, Math.min(1000, Math.round(n)));
              const ymin = clamp(Number(fb.ymin ?? 0));
              const xmin = clamp(Number(fb.xmin ?? 0));
              const ymax = clamp(Number(fb.ymax ?? 0));
              const xmax = clamp(Number(fb.xmax ?? 0));
              if (ymax > ymin + 8 && xmax > xmin + 8) {
                figureBox = { ymin, xmin, ymax, xmax };
              }
            }

            let figureAlign: FigureAlign | undefined;
            if (type === 'figure') {
              const leftGap = figureBox ? figureBox.xmin : 0;
              const rightGap = figureBox ? 1000 - figureBox.xmax : 0;
              const boxWidth = figureBox ? figureBox.xmax - figureBox.xmin : 0;
              const boxAlign: FigureAlign =
                !figureBox || (boxWidth >= 700 && Math.abs(leftGap - rightGap) <= 140)
                  ? 'center'
                  : rightGap - leftGap > 90
                  ? 'left'
                  : leftGap - rightGap > 90
                  ? 'right'
                  : 'center';

              const rawAlign = String(b.figureAlign || '').trim().toLowerCase();
              if (rawAlign === 'left' || rawAlign === 'center' || rawAlign === 'right') {
                figureAlign =
                  rawAlign === 'center' && figureBox && Math.abs(leftGap - rightGap) > 200
                    ? boxAlign
                    : (rawAlign as FigureAlign);
              } else {
                figureAlign = boxAlign;
              }
            }

            return {
              id: `blk-${Date.now()}-${idx}`,
              type,
              text: type === 'divider' ? '' : String(b.text ?? ''),
              indentLevel: type === 'bullet' || type === 'numbered' ? indentLevel : 0,
              marks: marks || undefined,
              options,
              mcqLayout: type === 'mcq' ? ('auto' as const) : undefined,
              figureBox,
              figureEnhance: type === 'figure' ? true : undefined,
              figureSize: type === 'figure' ? ('auto' as const) : undefined,
              figureAlign,
              pageIndex,
            };
          })
          .filter((b) => !(b.type === 'figure' && (!scanFigures || !b.figureBox)))
      : [];

    return sendJson(res, 200, {
      meta: {
        title: String(parsed.title || 'Untitled Document').trim(),
        subtitle: String(parsed.subtitle || '').trim(),
        totalMarks: String(parsed.totalMarks || '').trim(),
        detectedScripts: Array.isArray(parsed.detectedScripts)
          ? parsed.detectedScripts.map((s: unknown) => String(s))
          : [],
      },
      blocks: normalizedBlocks,
    });
  } catch (error: unknown) {
    console.error('Transcription error:', error);
    const errObj = error as { status?: number; message?: string };
    const status =
      typeof errObj?.status === 'number' && errObj.status >= 400 ? errObj.status : 500;
    return sendJson(res, status, {
      error: errObj?.message || 'Failed to transcribe handwritten paper. Please try again.',
    });
  }
}
