const { GoogleGenAI } = require('@google/genai');

const client = process.env.GEMINI_API_KEY
  ? new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY })
  : null;
const model = 'gemini-3.5-flash-lite';
const blockedPatterns = [
  /\b(?:fuck|fucking|shit|bitch|asshole|bastard|cunt|motherfucker)\b/i,
  /\b(?:idiot|moron|retard|loser)\b/i,
  /\b(?:kill yourself|go die|i will kill you|i'll kill you)\b/i,
];

function fallbackModeration(text) {
  return blockedPatterns.some((pattern) => pattern.test(text));
}

async function moderateMessage(text) {
  if (!client) return !fallbackModeration(text);
  try {
    const response = await client.models.generateContent({
      model,
      contents: `Classify this fan-chat message for toxicity, harassment, threats, or abuse. Reply with exactly SAFE or BLOCK.\nMessage: ${JSON.stringify(text)}`,
    });
    const decision = response.text.trim().toUpperCase();
    if (decision === 'SAFE') return true;
    if (decision === 'BLOCK') return false;
  } catch (err) {
    console.error('Gemini moderation failed; using keyword fallback:', err.message);
  }
  return !fallbackModeration(text);
}

function fallbackCommentary(ball) {
  const outcome = ball.isWicket
    ? `wicket (${ball.wicketType})`
    : `${ball.runs} run${ball.runs === 1 ? '' : 's'}`;
  return `${ball.over + 1}.${ball.ball}: ${ball.batter} - ${outcome}; ${ball.score}/${ball.wickets}.`;
}

async function commentaryForBall(ball) {
  if (!client) return fallbackCommentary(ball);
  try {
    const response = await client.models.generateContent({
      model,
      contents: `Write one concise line of cricket commentary using only this ball record. Do not add facts or infer events beyond these fields. Data: ${JSON.stringify({
        over: ball.over + 1,
        ball: ball.ball,
        batter: ball.batter,
        bowler: ball.bowler,
        runs: ball.runs,
        batterRuns: ball.batterRuns,
        extras: ball.extras,
        isWicket: ball.isWicket,
        wicketType: ball.wicketType,
        score: ball.score,
        wickets: ball.wickets,
        overs: ball.overs,
      })}`,
    });
    const line = response.text.replace(/\s+/g, ' ').trim();
    return line ? line.slice(0, 240) : fallbackCommentary(ball);
  } catch (err) {
    console.error('Gemini commentary failed; using ball-data fallback:', err.message);
    return fallbackCommentary(ball);
  }
}

async function answerMatchQuestion(question, context) {
  if (!client) return "I can't answer that from the available match data.";
  try {
    const response = await client.models.generateContent({
      model,
      contents: `Answer the question using ONLY the supplied SQLite match context. The context is the complete source of truth. Do not invent, estimate, or infer stats. If the context does not contain enough information to answer, reply exactly: "I can't answer that from the available match data."\n\nSQLite match context:\n${JSON.stringify(context)}\n\nQuestion: ${question}`,
    });
    const answer = response.text.trim();
    return answer || "I can't answer that from the available match data.";
  } catch (err) {
    console.error('Gemini match Q&A failed:', err.message);
    return "I can't answer that from the available match data.";
  }
}

module.exports = { moderateMessage, commentaryForBall, answerMatchQuestion };
