// Stateless OpenAI Chat Completions + /proxy SSE streaming client for subagents.

const LLM_RETRYABLE_STATUSES = new Set([408, 425, 429, 502, 503, 504]);

function _redactApiKey(text, apiKey) {
    const s = String(text || '');
    if (!apiKey || typeof apiKey !== 'string') return s;
    return s.split(apiKey).join('[redacted]');
}

function _makeAbortError(msg = 'Aborted') {
    const err = new Error(msg);
    err.name = 'AbortError';
    return err;
}

function _sleepWithSignal(ms, signal) {
    if (signal && signal.aborted) return Promise.reject(_makeAbortError());
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            if (signal) signal.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            reject(_makeAbortError());
        };
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
}

function _normalizeModelEntry(entry) {
    if (!entry || typeof entry !== 'object') {
        return { url: '', model: '', key: '', providerName: '', displayName: '', useProxy: false, hasVision: false };
    }
    const url = String(entry.url || entry.apiUrl || '').trim().replace(/\/+$/, '');
    const model = String(entry.name || entry.model || '').trim();
    const key = String(entry.key ?? entry.apiKey ?? '');
    const providerName = String(entry.providerName || entry.provider || '');
    const displayName = String(entry.displayName || model);
    const useProxy = !!entry.useProxy;
    const hasVision = !!(entry.hasVision !== undefined ? entry.hasVision : entry.vision);
    return { url, model, key, providerName, displayName, useProxy, hasVision, uuid: String(entry.uuid || ''), type: String(entry.type || 'llm'), contextWindow: Number(entry.contextWindow) || 0, params: (entry.params && typeof entry.params === 'object') ? entry.params : {}, resolvedParams: entry.resolvedParams || null, _provider: entry._provider || null, _model: entry._model || null };
}

function _resolveEffortForModel(requestedEffort, providerName, model) {
    let wire = '';
    if (typeof requestedEffort === 'string') {
        const norm = requestedEffort.trim().toLowerCase();
        if (norm && norm !== 'default') wire = norm;
    } else if (typeof window.getReasoningEffortWireValue === 'function') {
        wire = window.getReasoningEffortWireValue() || '';
    }
    if (!wire) return '';
    if (typeof window.getSupportedEfforts === 'function') {
        const supported = window.getSupportedEfforts(providerName, model);
        if (Array.isArray(supported) && supported.length) {
            if (supported.includes(wire)) return wire;
            if (typeof window.closestSupportedEffort === 'function') {
                return window.closestSupportedEffort(wire, supported) || '';
            }
            return '';
        }
    }
    return wire;
}

function _parseSupportedEffortsFromError(message) {
    const m = /supported levels:\s*([a-zA-Z][a-zA-Z]*(?:\s*,\s*[a-zA-Z][a-zA-Z]*)*)/.exec(String(message || ''));
    if (!m) return null;
    const list = [...new Set(m[1].split(',').map(s => s.trim().toLowerCase()).filter(Boolean))];
    return list.length ? list : null;
}

async function streamChatCompletion(opts = {}) {
    const {
        entry: rawEntry,
        messages = [],
        tools = [],
        effort,
        signal = null,
        idleTimeoutMs = 90000,
        maxRetries = 3,
        onReasoningDelta = null,
        onContentDelta = null,
        onToolCallsDelta = null,
        onUsage = null,
        onRetry = null
    } = opts;

    const entry = _normalizeModelEntry(rawEntry);
    if (!entry.url) {
        throw new Error(`No endpoint URL configured for model "${entry.model || 'unknown'}" (${entry.providerName || 'unknown provider'}).`);
    }
    if (!entry.model) {
        throw new Error('No model name configured for subagent completion.');
    }

    // sanitizeMessages whitelists role/content/name/tool_call_id/tool_calls, so
    // UI-only fields (ts, _meta) are intentionally dropped here — never forward
    // them to a provider.
    const reqMessages = typeof window.sanitizeMessages === 'function'
        ? window.sanitizeMessages(messages)
        : messages.slice();

    let wireEffort = _resolveEffortForModel(effort, entry.providerName, entry.model);
    let effortRetried = false;
    let attempt = 0;

    while (true) {
        if (signal && signal.aborted) throw _makeAbortError();

        const headers = { 'Content-Type': 'application/json' };
        if (entry.key) headers['Authorization'] = `Bearer ${entry.key}`;

        const targetUrl = `${entry.url}/chat/completions`;
        const reqUrl = entry.useProxy ? '/proxy' : targetUrl;
        if (entry.useProxy) headers['x-proxy-target'] = targetUrl;

        const requestBody = {
            model: entry.model,
            messages: reqMessages,
            stream: true,
            stream_options: { include_usage: true }
        };
        if (Array.isArray(tools) && tools.length > 0) {
            requestBody.tools = tools;
            requestBody.tool_choice = 'auto';
        }
        if (wireEffort) {
            requestBody.reasoning_effort = wireEffort;
        }
        if (typeof window.applyResolvedParamsToBody === 'function') {
            const resolved = entry.resolvedParams || (typeof window.resolveModelParams === 'function' ? window.resolveModelParams(entry) : null);
            const rejected = (typeof window.getRejectedParams === 'function') ? (window.getRejectedParams()[`${entry.providerName || ''}::${entry.model || ''}`] || []) : [];
            if (resolved) Object.assign(requestBody, window.applyResolvedParamsToBody({}, resolved, { rejected }));
        }

        const bodyStr = JSON.stringify(requestBody);
        const charLimit = typeof window.getRequestCharLimit === 'function'
            ? window.getRequestCharLimit(entry.providerName, entry.model)
            : (parseInt(window.AppConfig?.get('max-request-chars', '10000000') || '10000000', 10) || 0);
        if (charLimit > 0 && bodyStr.length > charLimit) {
            throw new Error(`Subagent request too large: ${bodyStr.length.toLocaleString()} characters exceeds the ${charLimit.toLocaleString()} limit for ${entry.model}.`);
        }

        const reqCtrl = new AbortController();
        let idleTimedOut = false;
        let idleTimer = null;

        const clearIdleTimer = () => {
            if (idleTimer !== null) {
                clearTimeout(idleTimer);
                idleTimer = null;
            }
        };
        const resetIdleTimer = () => {
            clearIdleTimer();
            if (idleTimeoutMs > 0) {
                idleTimer = setTimeout(() => {
                    idleTimedOut = true;
                    try { reqCtrl.abort(); } catch (_) {}
                }, idleTimeoutMs);
            }
        };

        const onOuterAbort = () => {
            clearIdleTimer();
            try { reqCtrl.abort(); } catch (_) {}
        };
        if (signal) {
            if (signal.aborted) throw _makeAbortError();
            signal.addEventListener('abort', onOuterAbort, { once: true });
        }

        let assistantText = '';
        let reasoningText = '';
        let finishReason = null;
        let latestUsage = null;
        // Distinguishes "the provider billed us 0" from "the provider told us nothing".
        let usageReported = false;
        const toolBuffer = {};
        let hasStreamedAny = false;

        try {
            resetIdleTimer();
            let resp;
            try {
                resp = await fetch(reqUrl, {
                    method: 'POST',
                    headers,
                    signal: reqCtrl.signal,
                    body: bodyStr
                });
            } catch (fetchErr) {
                if (signal && signal.aborted) throw _makeAbortError();
                if (idleTimedOut) {
                    const err = new Error(`Request timed out after ${Math.round(idleTimeoutMs / 1000)}s waiting for response.`);
                    err.retryable = true;
                    throw err;
                }
                const err = new Error(`Connection reset or server unreachable at ${entry.url}.`);
                err.retryable = true;
                throw err;
            }

            if (!resp.ok) {
                const errJson = await resp.json().catch(() => ({}));
                const detail = errJson.error?.message || (typeof errJson.error === 'string' ? errJson.error : '') || resp.statusText || '';
                const errMsg = _redactApiKey(`HTTP ${resp.status}${detail ? ': ' + detail : ''}`, entry.key);
                let retryable = LLM_RETRYABLE_STATUSES.has(resp.status)
                    || resp.headers.get('x-proxy-error') === 'unreachable';

                if (!effortRetried && wireEffort && /reasoning_effort/i.test(errMsg)) {
                    const supported = _parseSupportedEffortsFromError(errMsg);
                    if (supported && typeof window.setSupportedEfforts === 'function') {
                        try { window.setSupportedEfforts(entry.providerName, entry.model, supported); } catch (_) {}
                    }
                    wireEffort = (supported && typeof window.closestSupportedEffort === 'function')
                        ? (window.closestSupportedEffort(wireEffort, supported) || '')
                        : '';
                    effortRetried = true;
                    retryable = true;
                }

                const err = new Error(errMsg);
                err.retryable = retryable;
                err.status = resp.status;
                throw err;
            }

            if (!resp.body || typeof resp.body.getReader !== 'function') {
                throw new Error('Model endpoint did not return a readable stream.');
            }

            const reader = resp.body.getReader();
            const decoder = new TextDecoder();
            let sseBuffer = '';

            try {
                while (true) {
                    if (signal && signal.aborted) {
                        try { await reader.cancel(); } catch (_) {}
                        throw _makeAbortError();
                    }

                    resetIdleTimer();
                    let chunk;
                    try {
                        chunk = await reader.read();
                    } catch (readErr) {
                        if (signal && signal.aborted) throw _makeAbortError();
                        if (idleTimedOut) {
                            const err = new Error(`Stream idle timeout after ${Math.round(idleTimeoutMs / 1000)}s without data.`);
                            err.retryable = !hasStreamedAny;
                            throw err;
                        }
                        const err = new Error(_redactApiKey(readErr?.message || String(readErr), entry.key));
                        err.retryable = !hasStreamedAny;
                        throw err;
                    }

                    const { done, value } = chunk;
                    if (done) break;
                    resetIdleTimer();

                    sseBuffer += decoder.decode(value, { stream: true });
                    const lines = sseBuffer.split('\n');
                    sseBuffer = lines.pop() || '';

                    for (const rawLine of lines) {
                        const line = rawLine.trim();
                        if (!line.startsWith('data:')) continue;
                        const dataStr = line.replace(/^data:\s*/, '').trim();
                        if (!dataStr || dataStr === '[DONE]') continue;

                        let json;
                        try {
                            json = JSON.parse(dataStr);
                        } catch (_) {
                            continue;
                        }

                        if (json.error) {
                            const detail = json.error.message || JSON.stringify(json.error);
                            const err = new Error(_redactApiKey(detail, entry.key));
                            err.retryable = false;
                            throw err;
                        }

                        if (json.usage && typeof json.usage === 'object') {
                            const p = Number(json.usage.prompt_tokens) || 0;
                            const c = Number(json.usage.completion_tokens) || 0;
                            const t = Number(json.usage.total_tokens) || (p + c);
                            latestUsage = { prompt_tokens: p, completion_tokens: c, total_tokens: t };
                            usageReported = true;
                            if (typeof onUsage === 'function') {
                                try { onUsage(latestUsage); } catch (_) {}
                            }
                        } else if (json.timings && typeof json.timings === 'object') {
                            const p = Number(json.timings.prompt_n) || 0;
                            const c = Number(json.timings.predicted_n) || 0;
                            latestUsage = { prompt_tokens: p, completion_tokens: c, total_tokens: p + c };
                            usageReported = true;
                            if (typeof onUsage === 'function') {
                                try { onUsage(latestUsage); } catch (_) {}
                            }
                        }

                        if (!Array.isArray(json.choices) || !json.choices.length) continue;
                        const choice = json.choices[0];
                        if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
                            finishReason = choice.finish_reason;
                        }

                        const delta = choice.delta;
                        if (!delta || typeof delta !== 'object') continue;

                        const rChunk = delta.reasoning_content || delta.thinking || delta.reasoning || '';
                        if (rChunk) {
                            hasStreamedAny = true;
                            reasoningText += rChunk;
                            if (typeof onReasoningDelta === 'function') {
                                try { onReasoningDelta(rChunk, reasoningText); } catch (_) {}
                            }
                        }

                        if (delta.content) {
                            hasStreamedAny = true;
                            assistantText += delta.content;
                            if (typeof onContentDelta === 'function') {
                                try { onContentDelta(delta.content, assistantText); } catch (_) {}
                            }
                        }

                        if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) {
                            hasStreamedAny = true;
                            for (const tc of delta.tool_calls) {
                                const idx = (tc.index !== undefined && tc.index !== null) ? tc.index : 0;
                                if (!toolBuffer[idx]) {
                                    toolBuffer[idx] = {
                                        id: tc.id || `call_sa_${Date.now()}_${idx}`,
                                        name: tc.function?.name || '',
                                        args: tc.function?.arguments || ''
                                    };
                                } else {
                                    if (tc.id && !toolBuffer[idx].id) toolBuffer[idx].id = tc.id;
                                    if (tc.function?.name) toolBuffer[idx].name += tc.function.name;
                                    if (tc.function?.arguments) toolBuffer[idx].args += tc.function.arguments;
                                }
                            }
                            if (typeof onToolCallsDelta === 'function') {
                                try { onToolCallsDelta(toolBuffer); } catch (_) {}
                            }
                        }
                    }
                }
            } finally {
                if (signal && signal.aborted) {
                    try { reader.cancel(); } catch (_) {}
                }
            }

            const toolCalls = Object.keys(toolBuffer)
                .map(Number)
                .sort((a, b) => a - b)
                .map(idx => {
                    const t = toolBuffer[idx];
                    return {
                        id: t.id,
                        type: 'function',
                        function: { name: t.name, arguments: t.args }
                    };
                });

            return {
                content: assistantText,
                reasoning: reasoningText,
                toolCalls,
                usage: latestUsage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
                finishReason: finishReason || (toolCalls.length ? 'tool_calls' : 'stop'),
                // false ⇒ the zeros in `usage` mean "unknown", not "free".
                usageReported,
                // Request body size in characters, already computed for the char-limit guard.
                requestChars: bodyStr.length
            };
        } catch (err) {
            if (err && err.name === 'AbortError') throw err;
            if (signal && signal.aborted) throw _makeAbortError();

            const canRetry = !!(err && err.retryable) && !hasStreamedAny && attempt < maxRetries;
            if (!canRetry) {
                err.message = _redactApiKey(err?.message || String(err), entry.key);
                throw err;
            }

            attempt++;
            const delayMs = 2000 * Math.pow(2, attempt - 1);
            if (typeof onRetry === 'function') {
                try { onRetry({ attempt, maxRetries, delayMs, reason: _redactApiKey(err.message, entry.key) }); } catch (_) {}
            }
            await _sleepWithSignal(delayMs, signal);
        } finally {
            clearIdleTimer();
            if (signal) signal.removeEventListener('abort', onOuterAbort);
        }
    }
}

// --- AST_EXPORTS_START ---
window.streamChatCompletion = streamChatCompletion;
// --- AST_EXPORTS_END ---

export { streamChatCompletion };