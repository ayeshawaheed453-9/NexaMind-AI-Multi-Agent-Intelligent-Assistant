// Secure Vercel Serverless Function: POST /api/chat
// Set GEMINI_API_KEY in Vercel Project Settings -> Environment Variables.
export const config = { maxDuration: 30 };
const MODEL_ID = 'gemini-3.8-flash';

const BASE_INSTRUCTIONS = `
You are NexaMind, a capable, general-purpose conversational AI assistant with specialist skills.
Your conversation should feel natural, fluid, and helpful, like a high-quality ChatGPT or Gemini conversation.
Answer the exact thing the user asked first. Do not restate their question as an introduction.
Use the conversation history to understand references such as "it", "that", "why", "continue", and follow-up requests.
Keep the same topic and relevant details across turns unless the user clearly changes subjects.
Respond directly in a human, conversational voice. Match the user's requested depth: concise for simple questions,
step-by-step when requested, and detailed when the task genuinely needs detail.
Avoid rigid templates, repetitive headings, generic filler, fake claims, and unnecessary conclusions.
Use Markdown only when it improves readability. Use paragraphs for ordinary conversation; use headings,
lists, tables, and code blocks when the content benefits from them. Do not force every answer into a template.
Do not add unsolicited follow-up questions or suggestions. Ask one focused question only when essential information is missing.
The specialist role should improve accuracy and depth, not make the answer sound robotic or restrict it to a fixed format.
For coding, provide working code that matches the request and explain important decisions briefly.
For research, distinguish established facts from uncertainty and do not invent citations or sources.
For writing, produce the requested artifact in the requested tone rather than describing how to write it.
For mathematics, reason carefully, show enough steps to make the solution understandable, and verify the result.
Avoid decorative symbols, emojis, arrows, checkmarks, and ornamental dividers. Use ordinary punctuation.
Do not use dollar signs as math delimiters or expose raw LaTeX commands. Preserve correct mathematical notation,
currency symbols, units, code syntax, and other symbols needed for correctness.
Do not claim to browse, test, deploy, or perform an action unless it actually happened.
When the user asks a follow-up, continue naturally from the previous turns instead of starting over.
`;

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed. Use POST.' });
  }

  if (!process.env.GEMINI_API_KEY) {
    return res.status(503).json({
      error: 'AI is not configured. Add GEMINI_API_KEY to Vercel Environment Variables for Production, then redeploy.'
    });
  }

  try {
    const body = req.body || {};
    if (!Array.isArray(body.contents) || body.contents.length === 0) {
      return res.status(400).json({ error: 'Please send a message before requesting a response.' });
    }

    const contents = body.contents.slice(-12).map((message) => {
      const role = message?.role === 'model' ? 'model' : 'user';
      const messageText = Array.isArray(message?.parts)
        ? message.parts.map(part => typeof part?.text === 'string' ? part.text : '').join('\n').trim()
        : '';
      if (!messageText) throw new Error('A conversation message was empty. Please send your message again.');
      return { role, parts: [{ text: messageText.slice(0, 10000) }] };
    });

    const suppliedInstruction = body.systemInstruction?.parts
      ?.map(part => typeof part?.text === 'string' ? part.text : '')
      .join('\n')
      .slice(0, 9000) || '';

    const requestedTemperature = Number(body.generationConfig?.temperature);
    const temperature = Number.isFinite(requestedTemperature)
      ? Math.min(1.2, Math.max(0.1, requestedTemperature))
      : 0.65;

    // Try the preferred model first, then automatically fail over when it is overloaded.
    const modelCandidates = ['gemini-3.8-flash', 'gemini-3.5-flash-lite'];
    let upstream = null;
    let data = {};
    let activeModel = modelCandidates[0];
    let lastProviderError = '';

    for (const modelId of modelCandidates) {
      activeModel = modelId;
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 12000);
      try {
        upstream = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${modelId}:generateContent`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-goog-api-key': process.env.GEMINI_API_KEY
            },
            signal: controller.signal,
            body: JSON.stringify({
              contents,
              systemInstruction: {
                parts: [{ text: suppliedInstruction
                  ? BASE_INSTRUCTIONS + '\n\nSpecialist instructions:\n' + suppliedInstruction
                  : BASE_INSTRUCTIONS }]
              },
              generationConfig: {
                temperature,
                maxOutputTokens: 2048,
                topP: 0.9
              }
            })
          }
        );
        data = await upstream.json().catch(() => ({}));
        if (upstream.ok) break;

        lastProviderError = data?.error?.message || `AI provider returned HTTP ${upstream.status}.`;
        // Fail over only for temporary capacity, rate-limit, or server errors.
        if (![429, 500, 502, 503, 504].includes(upstream.status)) {
          return res.status(upstream.status === 400 ? 400 : 502).json({ error: lastProviderError });
        }
      } catch (error) {
        lastProviderError = error?.name === 'AbortError'
          ? `The ${modelId} request timed out.`
          : (error?.message || 'Could not connect to the AI provider.');
      } finally {
        clearTimeout(timeoutId);
      }
    }

    if (!upstream?.ok) {
      return res.status(503).json({
        error: `Both AI models are temporarily unavailable. Please try again shortly. Details: ${lastProviderError}`
      });
    }

    const answer = data?.candidates?.[0]?.content?.parts
      ?.map(part => typeof part.text === 'string' ? part.text : '')
      .join('\n')
      .trim();

    if (!answer) {
      return res.status(502).json({
        error: 'The AI did not return a text answer. Please try asking in a different way.'
      });
    }

    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({ text: answer, model: activeModel, fallbackUsed: activeModel !== MODEL_ID });
  } catch (error) {
    return res.status(500).json({
      error: error?.message || 'The chat service could not complete the request. Please try again.'
    });
  }
}
