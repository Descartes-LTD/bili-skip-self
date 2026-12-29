/**
 * OpenAI-compatible LLM client for the three ad-detection stages:
 * full-transcript fallback, candidate-window triage, and ASR-window verification.
 *
 * No provider-specific SDK is used: DeepSeek, Ollama, and custom providers all
 * speak /chat/completions. Model output is normalized and filtered by shared
 * detection helpers before it reaches the background pipeline.
 */
import {
  DANMAKU_SYSTEM_PROMPT,
  SYSTEM_PROMPT,
  buildDanmakuCandidatePrompt,
  buildPrompt,
  buildVerificationPrompt,
  chunkTranscript,
  formatTranscript,
  mergeSegments,
  normalizeSegments,
  parseModelOutput,
} from "../shared/detection.js";

export function chatCompletionsUrl(llm) {
  const provider = String(llm?.provider || "deepseek").trim() || "deepseek";
  let base = String(llm?.baseUrl || "").trim().replace(/\/+$/, "");

  if (!base) {
    if (provider === "ollama") base = "http://127.0.0.1:11434";
    else if (provider === "deepseek") base = "https://api.deepseek.com";
  }
  if (!base) return "";

  if (/\/chat\/completions$/.test(base)) return base;
  if (provider === "ollama" && !/\/v1$/.test(base)) {
    return `${base}/v1/chat/completions`;
  }
  return `${base}/chat/completions`;
}

export function validateLlmConfig(llm) {
  if (!llm || typeof llm !== "object") return "未配置 LLM";
  if (!String(llm.model || "").trim()) return "未填写 LLM 模型名称";
  if (!chatCompletionsUrl(llm)) return "未填写 LLM 接口地址";
  if (llm.provider === "deepseek" && !String(llm.apiKey || "").trim()) {
    return "请填写 DeepSeek API Key";
  }
  return "";
}

export async function callChatCompletion(llm, messages) {
  const configError = validateLlmConfig(llm);
  if (configError) throw new Error(configError);

  const url = chatCompletionsUrl(llm);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), llm.timeoutMs || 60000);
  const headers = { "Content-Type": "application/json" };
  if (String(llm.apiKey || "").trim()) {
    headers.Authorization = `Bearer ${String(llm.apiKey).trim()}`;
  }

  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers,
      credentials: "omit",
      signal: controller.signal,
      body: JSON.stringify({
        model: llm.model,
        messages,
        temperature: 0,
        stream: false,
      }),
    });
  } catch (error) {
    if (error?.name === "AbortError") throw new Error("LLM 请求超时");
    throw new Error(`无法连接 LLM 服务（${url}）：${error?.message || error}`);
  } finally {
    clearTimeout(timeout);
  }

  const text = await response.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`LLM 返回非 JSON（HTTP ${response.status}）：${text.slice(0, 200)}`);
  }

  if (!response.ok || json?.error) {
    const detail =
      typeof json?.error === "string"
        ? json.error
        : json?.error?.message || json?.message || text.slice(0, 300);
    throw new Error(`LLM 请求失败（HTTP ${response.status}）：${detail}`);
  }

  const content = json?.choices?.[0]?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === "string" ? part : part?.text || "")).join("");
  }
  throw new Error("LLM 返回格式不正确：缺少 choices[0].message.content");
}

export async function detectAdsWithLlm({ llm, title, duration, transcriptSegments }) {
  const chunks = chunkTranscript(transcriptSegments, 6000, 1);
  if (!chunks.length) {
    return { segments: [], warnings: [], chunks: 0 };
  }

  const rawAll = [];
  const warnings = [];
  let successes = 0;

  for (let index = 0; index < chunks.length; index += 1) {
    const prompt = buildPrompt({
      title,
      duration,
      transcriptText: formatTranscript(chunks[index]),
    });
    try {
      const content = await callChatCompletion(llm, [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: prompt },
      ]);
      const raw = parseModelOutput(content);
      rawAll.push(...raw);
      successes += 1;
    } catch (error) {
      warnings.push(
        `第 ${index + 1}/${chunks.length} 段识别失败：${error?.message || String(error)}`,
      );
    }
  }

  if (successes === 0) {
    throw new Error(warnings[0] || "LLM 识别失败");
  }

  return {
    segments: mergeSegments(normalizeSegments(rawAll)),
    warnings,
    chunks: chunks.length,
  };
}

export async function detectDanmakuCandidateWithLlm({ llm, title, duration, candidate }) {
  const content = await callChatCompletion(llm, [
    { role: "system", content: DANMAKU_SYSTEM_PROMPT },
    {
      role: "user",
      content: buildDanmakuCandidatePrompt({ title, duration, candidate }),
    },
  ]);
  return {
    segments: mergeSegments(normalizeSegments(parseModelOutput(content))),
  };
}

export async function verifyAdWithLlm({
  llm,
  title,
  duration,
  candidate,
  transcriptSegments,
}) {
  const transcriptText = formatTranscript(transcriptSegments);
  if (!transcriptText) return { segments: [] };

  const content = await callChatCompletion(llm, [
    { role: "system", content: SYSTEM_PROMPT },
    {
      role: "user",
      content: buildVerificationPrompt({
        title,
        duration,
        candidate,
        transcriptText,
      }),
    },
  ]);
  return {
    segments: mergeSegments(normalizeSegments(parseModelOutput(content))),
  };
}

export async function testLlmConnection(llm) {
  const configError = validateLlmConfig(llm);
  if (configError) throw new Error(configError);
  const content = await callChatCompletion(llm, [
    { role: "system", content: "你是一个连接测试助手，只输出 []。" },
    { role: "user", content: "请只输出 []" },
  ]);
  return { ok: true, sample: String(content).slice(0, 120) };
}
