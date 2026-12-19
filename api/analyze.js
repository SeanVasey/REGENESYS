// Vercel Function: POST /api/analyze
// Reads the OpenAI key from the server-only OPENAI_API_KEY variable.
// Never use a VITE_-prefixed name for secrets: Vite inlines those into the
// browser bundle.
import { handleAnalyze } from "../server/analyze.js";

export default {
  fetch(request) {
    return handleAnalyze(request, { apiKey: process.env.OPENAI_API_KEY });
  },
};
