import './workspace_changes.js';
import './session_controls.js';

const MAX_NETWORK_RETRIES = 5; // backoff 5s,10s,20s,40s,80s (~2.5 min)

// --- runTask.js ---
async function runTask(task, msgId, imageUrls, sessionId, opts = {}) {
    const isSyntheticWake = !!(opts && opts.isSyntheticWake);
    if (window.isWorkspaceReadOnly?.()) {
        if (!isSyntheticWake) showToast('This workspace is read-only in this window.', 'info');
        return;
    }
    if (state.workspaceReloading) {
        if (!isSyntheticWake) showToast('Workspace is reloading…', 'info');
        return;
    }
    const runSessionId = sessionId || state.activeSessionId;
    if (typeof ensureModelAndUISynced === 'function') ensureModelAndUISynced(runSessionId);
    let { url: apiUrl, model, key: apiKey, vision: runModelVision, useProxy, providerName, resolvedParams: runResolvedParams } = getCurrentModelInfo(runSessionId);
    const runCtx = sessionCtx(runSessionId);
    const runGen = getGenState(runSessionId);
    const isRunLive = () => runSessionId === state.activeSessionId;
    const mySeq = runGen.runSeq = (runGen.runSeq || 0) + 1;
    runGen.steerRunSeq = mySeq;
    runGen.controlEpoch = runGen.controlEpoch || 0;
    const isSuperseded = () => runGen.runSeq !== mySeq;
    let runSettled = false;
    let resolveRunSettled;
    const runSettledPromise = new Promise(resolve => { resolveRunSettled = resolve; });
    runGen.runSettledPromise = runSettledPromise;
    const settleRun = () => {
        if (runSettled) return;
        runSettled = true;
        resolveRunSettled();
        // Do not let an old run overwrite the settlement handle of a newer run.
        if (runGen.runSettledPromise === runSettledPromise) delete runGen.runSettledPromise;
    };
    try {
    // Whole-turn wall-clock anchor. Deliberately NOT runGen.genStartTime /
    // genSessionStartMs, which startSpinner() re-stamps on every LLM iteration
    // (chat_terminal.js) and are therefore per-iteration, not per-turn.
    const turnStartMs = (opts && opts.submitTs) || Date.now();
    // Record the whole-turn finish on this turn's assistant records. Idempotent
    // (never overwrites an existing tdone), so it is safe to call before every
    // renderGenStats() exit path below, including abort/error paths.
    const finishTurn = () => {
        if (typeof window.stampTurnFinish === 'function') window.stampTurnFinish(runCtx, mySeq, runGen);
        if (typeof window.stampTurnCardsInDom === 'function') window.stampTurnCardsInDom(runCtx, mySeq);
    };
    // Tags an error as a transient network/availability failure (retryable) or fatal.
    const tagErr = (err, retryable, status) => { err.retryable = !!retryable; if (status != null) err.status = status; return err; };

    runGen.isRunning = true;
    runGen.retryCancelled = false;
    runGen.paused = false;
    runGen.pauseWaiters = [];
    // A new explicit run is a fresh decision about pending work. Stop +
    // correction is the exception: older queued items stay gated.
    if (!opts || !opts.preserveQueuedDrainSuppression) runGen.suppressQueuedDrain = false;
    if (isRunLive()) updatePromptSendButton();

    let taskForModel = task;
    if (!isSyntheticWake && typeof window.buildWorkspaceChangeNoticeForTurn === 'function') {
        try {
            const notice = await window.buildWorkspaceChangeNoticeForTurn(runSessionId);
            if (notice) taskForModel = `${task}\n\n${notice}`;
        } catch (e) {
            console.warn('Workspace change check failed:', e);
        }
    }

    if (isSuperseded() || runGen.retryCancelled) {
        settleRun();
        deferSteerRequestsToQueue(runSessionId, mySeq);
        // If the superseding run has already settled, no one else will drain
        // the deferred items; drain one queued turn here. If it is still in
        // flight, its own cleanup performs the drain.
        if (isSuperseded() && !runGen.runSettledPromise && !isSessionRunning(runSessionId)
            && typeof window.drainQueuedPrompt === 'function') {
            window.drainQueuedPrompt(runSessionId);
        }
        if (!isSuperseded()) {
            runGen.isRunning = false;
            if (isRunLive()) updatePromptSendButton();
            window.subagentsCore?.onSessionIdleChanged?.(runSessionId);
        }
        return;
    }

    const userContent = (imageUrls && imageUrls.length > 0)
        ? [{ type: "text", text: taskForModel }, ...imageUrls.map(url => ({ type: "image_url", image_url: { url } }))]
        : taskForModel;

    const resolvedMsgId = msgId || genMessageId();
    const preparedPrompt = opts && opts.materializedPrompt;
    const msgRecord = { id: resolvedMsgId, role: "user", content: userContent, ts: turnStartMs };
    if (isSyntheticWake) {
        msgRecord.synthetic = true;
        msgRecord.syntheticKind = 'subagent_wake';
    }
    runCtx.messages.push(msgRecord);
    if (opts && typeof opts.onSyntheticCommitted === 'function') {
        try { opts.onSyntheticCommitted(); } catch (_) {}
    }
    if (opts && typeof opts.onUserCommitted === 'function') {
        try { opts.onUserCommitted(); } catch (_) {}
    }
    if (preparedPrompt) {
        try {
            if (isRunLive()) print(preparedPrompt.html, '', runSessionId);
            else if (typeof window.print === 'function') window.print(preparedPrompt.html, '', runSessionId);
        } finally {
            delete msgRecord.controlId;
        }
    }
    if (isSyntheticWake) {
        const noticeHtml = window.subagentsCore?.buildWakeNoticeHtml?.(opts.wakeItems)
            || `<div class="subagent-wake-notice"><span class="icon">notifications_active</span><span>Background subagents finished</span></div>`;
        print(noticeHtml, '', runSessionId);
        runGen.hasNewContent = true;
    }
    if (isRunLive()) updateWelcomeVisibility();
    if (!isSyntheticWake) {
        maybeUpdateSessionTitleFromPrompt(task, runSessionId).catch(() => {});
    }

    try {
        await maybeAutoCompress(runSessionId);
    } catch (e) {
        console.warn('Auto-compress failed:', e);
    }

    if (runGen.retryCancelled) {
        runGen.isRunning = false;
        settleRun();
        deferSteerRequestsToQueue(runSessionId, mySeq);
        if (isRunLive()) updatePromptSendButton();
        return;
    }

    // File-change blame (see fs.record/currentPromptCtx) is stamped with this
    // same id, so a revert can be targeted by the unified message id.
    runGen.currentPromptContext = {
        id: resolvedMsgId,
        text: task,
        ts: Date.now()
    };

    let isDone = false;

    const runMode = opts.mode || state.mode;
    let activeTools = getToolsForMode(runMode, !!runModelVision);
    const runModeSession = state.sessions[runSessionId];

    // The system prompt depends on the mode and the tools offered, so rebuild it each run.
    let currentSystemPrompt = buildDynamicSystemPrompt(runMode, activeTools.map(t => t.function.name));
    if (runModeSession) {
        runModeSession.systemPrompt = currentSystemPrompt;
        runModeSession.systemPromptMode = runMode;
    }
    runGen.retryAttempt = 0;
    runGen.overflowRetries = 0;
    runGen.overflowElideKeep = null;
    runGen.effortRetried = false;
    runGen.retryCancelled = false;

        let firstIteration = true;
        let iterController = null;
        while (!isDone) {
            // Pause gate 1: halt before steering injection and the next LLM
            // request. In-flight streaming already rendered stays as-is.
            if (typeof window.waitWhilePaused === 'function') {
                const accepted = await window.waitWhilePaused(runGen);
                if (!accepted || isSuperseded() || runGen.retryCancelled) break;
            }
            if (!firstIteration) {
                try {
                    await maybeAutoCompress(runSessionId);
                } catch (e) {
                    console.warn('Mid-turn auto-compress failed:', e);
                }
                // Aborting auto-compression mid-turn must abort the entire run,
                // otherwise the loop silently starts a fresh generation afterwards.
                if (runGen.retryCancelled) {
                    runGen.genFinishReason = 'abort';
                    if (!runGen.genEndTime) runGen.genEndTime = performance.now();
                    finishTurn(); renderGenStats(runSessionId);
                    break;
                }
            }
            firstIteration = false;

            // This is the only steering injection point. It runs after
            // auto-compression and after the previous iteration has committed
            // every tool result (including synthetic results for unexecuted calls).
            if (!isSuperseded() && !runGen.retryCancelled) {
                const steeringItems = consumeSteerRequestsForRun(runSessionId, mySeq);
                if (steeringItems.length) {
                    let steeringRecords;
                    let steeringRenderHTML;
                    try {
                        steeringRecords = steeringItems.map(item => {
                            const materialized = materializePendingPrompt(item, { sessionId: runSessionId, steered: true });
                            const content = materialized.attachedImageUrls.length
                                ? [{ type: 'text', text: materialized.fullPromptForLLM }, ...materialized.attachedImageUrls.map(url => ({ type: 'image_url', image_url: { url } }))]
                                : materialized.fullPromptForLLM;
                            return {
                                id: materialized.msgId,
                                role: 'user',
                                content,
                                ts: materialized.submitTs,
                                deliveryMode: 'steer',
                                runSeq: mySeq,
                                sessionId: runSessionId,
                                preparedPrompt: materialized
                            };
                        });
                        // Validate every render payload before changing either
                        // the transcript or the pending queue.
                        steeringRenderHTML = steeringRecords.map(record => record.preparedPrompt?.html);
                        if (steeringRenderHTML.some(html => !html)) throw new Error('Missing prepared steering HTML');
                    } catch (error) {
                        prependSteerRequests(runSessionId, steeringItems);
                        throw error;
                    }
                    if (!isSuperseded() && !runGen.retryCancelled
                        && steeringItems.every(item => !item.cancelled)
                        && appendSteeringRecords(runCtx.messages, steeringRecords, mySeq)) {
                        steeringRenderHTML.forEach(html => {
                            try {
                                if (isRunLive()) print(html, '', runSessionId);
                                else if (typeof window.print === 'function') window.print(html, '', runSessionId);
                            } catch (error) {
                                // A rendering failure must not abort the model
                                // turn after clean provider records were committed.
                                console.warn('Failed to render steering message:', error);
                            }
                        });
                        runGen.hasNewContent = true;
                        await saveSession(runSessionId);
                        if (isRunLive()) renderQueuedPromptBanner();
                    } else {
                        // Defensive: never split an assistant tool-call block.
                        console.warn('Steering injection deferred: unsafe boundary or superseded run; restoring steering requests');
                        prependSteerRequests(runSessionId, steeringItems);
                    }
                }
            }
            if (isSuperseded() || runGen.retryCancelled) break;

            startSpinner(`Running (${runMode} mode...`, runSessionId);
            iterController = new AbortController();
            runGen.activeController = iterController;
            if (runGen.thinkingTimerInterval) {
                clearInterval(runGen.thinkingTimerInterval);
                runGen.thinkingTimerInterval = null;
            }

            // Reset per-request stream state.
            let assistantText = "";
            let streamDiv = null;
            let reasoningText = "";
            let toolBuffer = {};
            let thoughtDiv = null;
            let thinkingStartTime = null;
            let thinkingFinished = false;
            let sseBuffer = "";
            let lastRenderTime = 0;
            let renderPending = false;

            try {
            // Retention is on by default (constants.js): without it every
            // preview_image data URL was re-sent on every request forever.
            // After an overflow, overflowElideKeep tightens the keep count
            // (see the outer-catch recovery below).
            const retentionOn = AppConfig.get('image-retention-enabled', 'true') === 'true';
            // 0 = unlimited (no retention trimming); negative/invalid -> 8.
            const _keepRaw = parseInt(AppConfig.get('image-retention-keep', '8'), 10);
            const configuredKeep = !Number.isFinite(_keepRaw) || _keepRaw < 0 ? 8 : _keepRaw === 0 ? Infinity : Math.min(Math.max(_keepRaw, 1), 64);
            const keepImages = runGen.overflowElideKeep != null ? runGen.overflowElideKeep : configuredKeep;
            const outgoingMessages = runModelVision && retentionOn
                ? limitImagesInMessages(runCtx.messages, keepImages, { exact: runGen.overflowElideKeep != null })
                : (runModelVision ? runCtx.messages : stripImagesFromMessages(runCtx.messages));
            // sanitizeMessages whitelists role/content/name/tool_call_id/tool_calls,
            // so UI-only fields (ts, _meta) are intentionally dropped here — never
            // forward them to a provider.
            const reqMessages = sanitizeMessages([
                { role: "system", content: currentSystemPrompt },
                ...outgoingMessages
            ]);

            const headers = { "Content-Type": "application/json" };
            if (apiKey) {
                headers["Authorization"] = `Bearer ${apiKey}`;
            }

            let resp;
            if (!apiUrl) {
                throw tagErr(new Error(`No endpoint URL configured for model "${model || 'unknown'}" (${providerName || 'unknown provider'}). Check Settings -> Models.`), false);
            }
            // Build the body BEFORE the fetch-only try so the char guard is
            // not misclassified as a connection error (it used to be caught
            // by the fetch catch and retried as "server unreachable").
            const targetUrl = `${apiUrl}/chat/completions`;
            const reqUrl = useProxy ? '/proxy' : targetUrl;
            if (useProxy) headers["x-proxy-target"] = targetUrl;
            const requestBody = {
                model: model,
                messages: reqMessages,
                tools: activeTools,
                tool_choice: "auto",
                stream: true,
                stream_options: { include_usage: true }
            };
            // Thinking level: 'Default' (or empty) sends nothing; otherwise the lowercase value.
            const wireEffort = typeof getReasoningEffortWireValue === 'function' ? getReasoningEffortWireValue() : '';
            if (wireEffort) requestBody.reasoning_effort = wireEffort;
            if (typeof applyResolvedParamsToBody === 'function' && runResolvedParams) {
                const rejected = (typeof getRejectedParams === 'function') ? (getRejectedParams()[`${providerName || ''}::${model || ''}`] || []) : [];
                Object.assign(requestBody, applyResolvedParamsToBody({}, runResolvedParams, { rejected }));
            }
            const bodyStr = JSON.stringify(requestBody);
            const session = state.sessions[runSessionId];
            if (session) session.lastRequestChars = bodyStr.length;
            const charLimit = typeof getRequestCharLimit === 'function' ? getRequestCharLimit(providerName, model) : (parseInt(AppConfig.get('max-request-chars', '10000000'), 10) || 0);
            if (charLimit > 0 && bodyStr.length > charLimit) {
                const err = tagErr(new Error(`Request too large: ${bodyStr.length.toLocaleString()} characters exceeds the ${charLimit.toLocaleString()} char limit for ${model} (a payload-size limit, not the model window). Options: enable Settings → Image Context → Only send the most recent images, run /compress, start a new session, or raise max-request-chars.`), false);
                // 'chars', not a context overflow: base64 image payloads inflate
                // request chars far beyond token usage. Recovery elides images
                // first and must not compress when compress-enabled is off.
                err.overflowish = 'chars';
                err.bodyChars = bodyStr.length;
                throw err;
            }
            try {
                resp = await fetch(reqUrl, {
                    method: "POST",
                    headers: headers,
                    signal: runGen.activeController.signal,
                    body: bodyStr
                });
            } catch(fetchErr) {
                if (fetchErr.name === 'AbortError') {
                    if (runGen.thinkingTimerInterval) {
                        clearInterval(runGen.thinkingTimerInterval);
                        runGen.thinkingTimerInterval = null;
                    }
                    runGen.isThinkingNow = false;
                    break;
                }
                throw tagErr(new Error(`Connection reset or server unreachable at ${apiUrl}. Verify local LLM server is running and CORS is enabled.`), true);
            }

            if (!resp.ok) {
                const errJson = await resp.json().catch(() => ({}));
                const detail = errJson.error?.message || (typeof errJson.error === 'string' ? errJson.error : '') || resp.statusText || '';
                const errMsg = `HTTP ${resp.status}${detail ? ': ' + detail : ''}`;
                // Only transient availability statuses retry. 500 is deliberately fatal.
                let retryable = [408, 425, 429, 502, 503, 504].includes(resp.status)
                    || resp.headers.get('x-proxy-error') === 'unreachable';
                if (typeof handleReasoningEffortError === 'function' && /reasoning_effort/i.test(errMsg)) {
                    let fixed = false;
                    try { fixed = !!handleReasoningEffortError(errMsg, providerName, model); } catch (_) {}
                    if (fixed && !runGen.effortRetried) { runGen.effortRetried = true; retryable = true; }
                }
                if (resp.status === 400 && !runGen.paramRetried && /temperature|top_p|frequency_penalty|presence_penalty|max_tokens|max_completion_tokens|stop|seed/i.test(detail || '')) {
                    try {
                        const keys = ['temperature', 'top_p', 'frequency_penalty', 'presence_penalty', 'stop', 'seed', 'max_tokens', 'max_completion_tokens'].filter(k => k in requestBody);
                        if (keys.length) { markParamsRejected(providerName, model, keys); runGen.paramRetried = true; retryable = true; }
                    } catch (_) {}
                }
                const httpErr = tagErr(new Error(errMsg), retryable, resp.status);
                // Provider-side overflow (context-length / 413) is recoverable:
                // the outer-catch handler compresses/elides and retries.
                if (resp.status === 413 || /request too large|context[_ ]length|maximum context|too many tokens|prompt is too long|input length/i.test(detail)) {
                    httpErr.overflowish = 'context';
                    // Learned caps only from provider rejections — recording the
                    // local char-guard trip would ratchet the limit down on
                    // every retry. Record the last successful request size as
                    // the cap the provider actually accepted.
                    if (typeof setLearnedRequestCharLimit === 'function' && session?.lastRequestChars) {
                        setLearnedRequestCharLimit(providerName, model, session.lastRequestChars);
                    }
                }
                throw httpErr;
            }

            // Reconnected: strip the retry/reconnect message.
            clearRetryStatus(runSessionId);
            const reader = resp.body.getReader();
            const decoder = new TextDecoder();
            stopSpinner(runSessionId);
            startSpinner("Generating response...", runSessionId);

            runGen.skipThinkingRequested = false;

            function clearAnyThinkingTimer() {
                if (runGen.thinkingTimerInterval) {
                    clearInterval(runGen.thinkingTimerInterval);
                    runGen.thinkingTimerInterval = null;
                }
            }

            function startThinkingTimer(container) {
                if (thinkingFinished) return;
                clearAnyThinkingTimer();
                thinkingStartTime = Date.now();
                const timeoutSec = parseInt(document.getElementById('settings-thinking-timeout').value, 10) || -1;

                runGen.thinkingTimerInterval = setInterval(() => {
                    if (!container || thinkingFinished) {
                        clearAnyThinkingTimer();
                        return;
                    }
                    const elapsed = Date.now() - thinkingStartTime;
                    const timerEl = container.querySelector('.thought-timer');
                    if (timerEl && thinkingStartTime) {
                        timerEl.innerText = `Thinking (${formatDuration(elapsed)})...`;
                    }
                    if (timeoutSec > 0 && elapsed > timeoutSec * 1000) {
                        clearAnyThinkingTimer();
                        if (runGen.activeController) {
                            runGen.skipThinkingRequested = true;
                            runGen.activeController.abort();
                        }
                    }
                }, 100);
            }

            function stopThinkingTimer(container) {
                clearAnyThinkingTimer();
                if (thinkingFinished) return;
                thinkingFinished = true;
                runGen.isThinkingNow = false;

                if (container) {
                    if (thinkingStartTime) {
                        const elapsed = Date.now() - thinkingStartTime;
                        const timerEl = container.querySelector('.thought-timer');
                        if (timerEl) {
                            timerEl.innerText = `Thought for ${formatDuration(elapsed)}`;
                        }
                        thinkingStartTime = null;
                    }
                    const skipBtn = container.querySelector('.btn-skip-thinking');
                    if (skipBtn) skipBtn.remove();
                    const box = container.querySelector('.thought-box');
                    if (box && !box.classList.contains('collapsed')) {
                        box.classList.add('collapsed');
                    }
                    saveSession(runSessionId);
                }
            }

            while (true) {
                // Abort check before blocking on the reader: cancel the body stream
                // so the connection is actually torn down, not just logically stopped.
                if (!runGen.activeController || runGen.activeController.signal.aborted) {
                    try { reader.cancel(); } catch (_) {}
                    break;
                }

                let chunk;
                try {
                    chunk = await reader.read();
                } catch(readErr) {
                    if (runGen.skipThinkingRequested || runGen.activeController === null) break;
                    throw tagErr(readErr instanceof Error ? readErr : new Error(String(readErr)), true);
                }
                const { done, value } = chunk;
                if (done) break;

                sseBuffer += decoder.decode(value, { stream: true });
                const lines = sseBuffer.split('\n');
                sseBuffer = lines.pop() || "";

                for (const rawLine of lines) {
                    const line = rawLine.trim();
                    if (!line.startsWith('data:')) continue;
                    const dataStr = line.replace(/^data:\s*/, '').trim();
                    if (dataStr === '[DONE]') continue;
                    try {
                        const json = JSON.parse(dataStr);

                        if (json.error) {
                            throw tagErr(new Error(json.error.message || JSON.stringify(json.error)), false);
                        }

                        let hasUsage = false;
                        let latestTokenUsage = null;

                        if (json.usage) {
                            latestTokenUsage = json.usage;
                            if (json.usage.completion_tokens != null) {
                                runGen.actualGenTokenCount = json.usage.completion_tokens;
                            }
                            hasUsage = true;
                        }

                        if (json.timings) {
                            if (!hasUsage) {
                                const promptN = json.timings.prompt_n || 0;
                                const prevTokenUsage = state.sessions[runSessionId]?.lastTokenUsage;
                                const prevPrompt = prevTokenUsage?.prompt_tokens || 0;

                                latestTokenUsage = {
                                    prompt_tokens: Math.max(promptN, prevPrompt),
                                    completion_tokens: json.timings.predicted_n || 0,
                                    total_tokens: Math.max(promptN, prevPrompt) + (json.timings.predicted_n || 0)
                                };
                                if (json.timings.predicted_n != null) {
                                    runGen.actualGenTokenCount = json.timings.predicted_n;
                                }
                            }

                            if (json.timings.predicted_per_second != null) {
                                runGen.genServerTks = json.timings.predicted_per_second;
                            } else if (json.timings.predicted_ms != null && json.timings.predicted_n != null && json.timings.predicted_ms > 0) {
                                runGen.genServerTks = json.timings.predicted_n / (json.timings.predicted_ms / 1000);
                            }
                        }

                        if (latestTokenUsage) {
                            if (state.sessions[runSessionId]) state.sessions[runSessionId].lastTokenUsage = latestTokenUsage;
                            runGen.postCompressTokenOverride = null;
                            if (isRunLive()) {
                                state.lastTokenUsage = latestTokenUsage;
                                updateTokenStatus(latestTokenUsage);
                            }
                        }

                        if (!json.choices || !json.choices.length) continue;

                        const finishReason = json.choices[0].finish_reason;
                        if (finishReason !== undefined && finishReason !== null) {
                            runGen.genFinishReason = finishReason;
                        }

                        const delta = json.choices[0].delta;
                        if (!delta) continue;

                        if (!runGen.genFirstTokenTime && (delta.content || delta.reasoning_content || delta.thinking || delta.tool_calls)) {
                            runGen.genFirstTokenTime = performance.now();
                        }
                        if (delta.content) {
                            runGen.genTokenCount += Math.max(1, Math.round(delta.content.length / 4));
                        }
                        if (delta.reasoning_content || delta.thinking) {
                            runGen.genTokenCount += Math.max(1, Math.round((delta.reasoning_content || delta.thinking || '').length / 4));
                        }

                        let rChunk = delta.reasoning_content || delta.thinking || "";
                        if (rChunk && !thinkingFinished) {
                            runGen.isThinkingNow = true;
                            reasoningText += rChunk;
                            renderPending = true;
                        }

                        if (delta.content) {
                            assistantText += delta.content;
                            renderPending = true;
                        }

                        if (delta.tool_calls) {
                            if (thoughtDiv && !thinkingFinished) {
                                stopThinkingTimer(thoughtDiv);
                            }
                            for (const tc of delta.tool_calls) {
                                if (!toolBuffer[tc.index]) {
                                    toolBuffer[tc.index] = { id: tc.id, name: tc.function?.name || "", args: tc.function?.arguments || "" };
                                } else {
                                    if (tc.function?.name) toolBuffer[tc.index].name += tc.function.name;
                                    if (tc.function?.arguments) toolBuffer[tc.index].args += tc.function.arguments;
                                }
                            }
                            if (isRunLive()) {
                                if (!runGen.pendingToolDiv) {
                                    runGen.pendingToolDiv = print(`<div class="log-entry" data-pending-tool="1" style="color:var(--dim);"><span class="spinner-icon">${frames[0]}</span><span class="pending-tool-label">Preparing tool call...</span></div>`, "", runSessionId);
                                }
                                const pendingLabel = runGen.pendingToolDiv && runGen.pendingToolDiv.querySelector('.pending-tool-label');
                                if (pendingLabel) {
                                    const names = Object.values(toolBuffer).map(t => t.name).filter(n => n).join(', ');
                                    pendingLabel.innerText = names ? `Writing tool: ${names}...` : 'Preparing tool call...';
                                }
                                renderPendingToolPreview(toolBuffer, runSessionId);
                                reorderSpinnerToBottom(runSessionId);
                                smartScroll();
                            }
                        }
                    } catch(e) { if (e && e.retryable !== undefined) throw e; }
                }

                if (renderPending && performance.now() - lastRenderTime > 50) {
                    lastRenderTime = performance.now();
                    renderPending = false;

                    if (isRunLive()) {
                        // reasoningText and assistantText are already-clean accumulators.

                        if (reasoningText && !thinkingFinished) {
                            if (!thoughtDiv) {
                                thoughtDiv = print(`
                                    <div class="thought-box collapsed">
                                        <div class="thought-header">
                                            <span class="icon icon-chevron">expand_more</span>
                                            <span class="icon" style="font-size:14px; color:var(--dim);">psychology</span>
                                            <span class="thought-timer">Thinking (0.0s)...</span>
                                            <button class="btn-skip-thinking icon-btn" title="Skip thinking and proceed">
                                                <span class="icon" style="font-size:12px;">fast_forward</span>
                                            </button>
                                        </div>
                                        <div class="thought-body"></div>
                                    </div>
                                `, "", runSessionId);
                                startThinkingTimer(thoughtDiv);
                            }
                            const bodyEl = thoughtDiv.querySelector('.thought-body');
                            if (bodyEl) bodyEl.innerText = reasoningText;
                            reorderSpinnerToBottom(runSessionId);
                            smartScroll();

                            const lastLine = reasoningText.trim().split('\n').pop();
                            if (lastLine) updateSpinnerText(lastLine, runSessionId);
                        }

                        // Visible content means thinking is over.
                        if (assistantText.trim() && thoughtDiv && !thinkingFinished) {
                            stopThinkingTimer(thoughtDiv);
                        }

                        if (assistantText.trim() || streamDiv) {
                            if (!streamDiv && assistantText.trim()) {
                                streamDiv = print("", `log-entry md-content msg-stamped mode-${runMode}`, runSessionId);
                                if (streamDiv) streamDiv.setAttribute('data-mode', runMode);
                                runGen.currentAssistantDiv = streamDiv;
                            }
                            if (streamDiv) {
                                patchMarkdownStream(streamDiv, normalizeBlockHTML(formatMarkdownSnippet(assistantText)));
                                reorderSpinnerToBottom(runSessionId);
                                smartScroll();
                            }
                        }
                    }
                }
            }

            if (renderPending) {
                if (isRunLive()) {
                    if (reasoningText && !thinkingFinished && thoughtDiv) {
                        const bodyEl = thoughtDiv.querySelector('.thought-body');
                        if (bodyEl) bodyEl.innerText = reasoningText;
                    }

                    if (assistantText.trim() || streamDiv) {
                        if (!streamDiv && assistantText.trim()) {
                            streamDiv = print("", `log-entry md-content msg-stamped mode-${runMode}`, runSessionId);
                            if (streamDiv) streamDiv.setAttribute('data-mode', runMode);
                            runGen.currentAssistantDiv = streamDiv;
                        }
                        if (streamDiv) {
                            patchMarkdownStream(streamDiv, normalizeBlockHTML(formatMarkdownSnippet(assistantText)));
                        }
                    }
                    reorderSpinnerToBottom(runSessionId);
                    smartScroll();
                }
            }

            runGen.isThinkingNow = false;
            stopSpinner(runSessionId);

            if (!isRunLive()) {
                if (reasoningText && reasoningText.trim()) {
                    print(
                        `<div class="thought-box collapsed">` +
                            `<div class="thought-header">` +
                                `<span class="icon icon-chevron">expand_more</span>` +
                                `<span class="icon" style="font-size:14px; color:var(--dim);">psychology</span>` +
                                `<span class="thought-timer">Thought</span>` +
                            `</div>` +
                            `<div class="thought-body">${escapeHTML(reasoningText)}</div>` +
                        `</div>`,
                        "", runSessionId
                    );
                }
                if (assistantText.trim()) {
                    const el = print(normalizeBlockHTML(formatMarkdownSnippet(assistantText)), `log-entry md-content msg-stamped mode-${runMode}`, runSessionId);
                    if (el) el.setAttribute('data-mode', runMode);
                    // Non-live sessions get no element back from print(); the stamp
                    // is filled in from _meta at the next restoreActiveSessionContent.
                }
            }

            if (thoughtDiv) {
                stopThinkingTimer(thoughtDiv);
            }

            if (streamDiv) {
                attachAssistantCopyAction(streamDiv, assistantText);
            }

            if (runGen.pendingToolDiv) {
                runGen.pendingToolDiv.remove();
                runGen.pendingToolDiv = null;
            }

            if (runGen.skipThinkingRequested) {
                runGen.skipThinkingRequested = false;

                if (thoughtDiv) {
                    stopThinkingTimer(thoughtDiv);
                    const box = thoughtDiv.querySelector('.thought-box');
                    const timerEl = thoughtDiv.querySelector('.thought-timer');
                    const iconEl = thoughtDiv.querySelector('.thought-header .icon:not(.icon-chevron)');
                    if (box) box.classList.add('skipped');
                    if (timerEl) timerEl.innerText = `Skipped after ${timerEl.innerText.match(/[\d.]+[ms]+/)?.[0] || ''}`.trim();
                    if (iconEl) iconEl.innerText = 'fast_forward';
                }

                let partialContent = '';
                const keepSkipped = getDuoSwitch(document.getElementById('settings-keep-skipped-thinking'));

                if (reasoningText) {
                    if (keepSkipped) {
                        partialContent = `\n[thinking skipped by user - partial reasoning preserved]\n${reasoningText}\n`;
                    } else {
                        partialContent = `\n[thinking skipped by user]\n`;
                    }
                }
                if (assistantText) {
                    partialContent += assistantText;
                }

                runCtx.messages.push({
                    role: "assistant",
                    content: partialContent || "[Thinking stopped by user]",
                    _meta: { runSeq: mySeq, model, provider: providerName, tstart: turnStartMs }
                });
                runGen.hasNewContent = true;

                runCtx.messages.push({
                    role: "user",
                    content: "The user requested to skip the remaining thinking process. Please proceed directly with answering or executing the necessary tools now."
                });

                saveSession(runSessionId);
                continue;
            }

            const toolCalls = Object.values(toolBuffer).map(t => ({
                id: t.id, type: "function", function: { name: t.name, arguments: t.args }
            }));

            const assistantIdx = runCtx.messages.push({
                role: "assistant",
                content: assistantText || null,
                ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
                // _meta is UI-only bookkeeping for the per-message stamp.
                // tdone is filled in at the turn's finish points (stampTurnFinish),
                // since this push happens mid-turn. sanitizeMessages drops it
                // before any request leaves the app.
                _meta: {
                    runSeq: mySeq,
                    model,
                    provider: providerName,
                    tstart: turnStartMs,
                    tok: runGen.actualGenTokenCount ?? null
                }
            }) - 1;
            // Pair this card with its record so the finish stamp can find it again
            // even when a turn produced several assistant cards (one per iteration).
            if (streamDiv) streamDiv.dataset.msgIdx = String(assistantIdx);
            runGen.hasNewContent = true;
            saveSession(runSessionId);

            if (toolCalls.length > 0) {
                let toolGroupContainer = null;
                if (toolCalls.length > 1 && isRunLive()) {
                    toolGroupContainer = document.createElement('div');
                    toolGroupContainer.className = 'tool-group collapsed';
                    toolGroupContainer.innerHTML = `
                        <div class="tool-group-header">
                            <span class="icon icon-chevron">expand_more</span>
                            <span class="icon tool-group-result-icon" title="Running..."></span>
                            <span class="tool-badge">tools</span>
                            <span class="tool-summary">${toolCalls.length} tool calls</span>
                        </div>
                        <div class="tool-group-body"></div>
                    `;
                    if (runGen.spinEl && runGen.spinEl.parentNode === term) {
                        term.insertBefore(toolGroupContainer, runGen.spinEl);
                    } else {
                        term.appendChild(toolGroupContainer);
                    }
                }
                // Finalizes the group header's result icon once every call in the batch
                // has settled: a green check when all succeeded, otherwise the red error
                // glyph (matching markToolGroupFailed's icon). Called from both the
                // completion path below and the abort paths in processSingleCall.
                const finalizeToolGroupResult = () => {
                    if (!toolGroupContainer) return;
                    const iconEl = toolGroupContainer.querySelector('.tool-group-result-icon');
                    if (!iconEl || !iconEl.isConnected) return;
                    const anyFailure = toolGroupContainer.classList.contains('failed');
                    iconEl.classList.remove('running');
                    iconEl.classList.add(anyFailure ? 'failed' : 'success');
                    iconEl.textContent = anyFailure ? 'error' : 'check';
                    iconEl.title = anyFailure ? 'One or more tool calls failed' : 'All tool calls succeeded';
                };
                // Runs one tool call end-to-end: validate args, render its box, execute, render the
                // result. Safe to run concurrently with sibling calls since it touches no shared
                // mutable state besides DOM append (each call gets its own runningBox/args).
                // Result-message pushes are done separately (commitCallResult) so transcript order
                // always matches the model's original call order regardless of completion order.
                const processSingleCall = async (call) => {
                    let args = {};
                    let parseError = null;
                    try {
                        const raw = (call.function.arguments || '').trim();
                        args = raw ? JSON.parse(raw) : {};
                    } catch(e) { parseError = e; }

                    const validation = validateToolArgs(call.function.name, args, call.function.arguments, parseError);
                    if (!validation.valid) {
                        const errMsg = `ERROR: Invalid arguments for tool "${call.function.name}":\n- ${validation.errors.join('\n- ')}`;
                        safeRenderToolCallBox(call.function.name, args, errMsg, false, true, toolGroupContainer, null, runSessionId, null, summarizeToolError(errMsg));
                        markToolGroupFailed(toolGroupContainer, call.function.name, errMsg);
                        finalizeToolGroupResult();
                        runGen.hasNewContent = true;
                        return { call, args, resStr: errMsg, aborted: false };
                    }

                    const matchingTool = toolRegistry[call.function.name];
                    const usesToolBox = !(matchingTool && Number(matchingTool.toolBox) === 0);
                    const runningBox = usesToolBox
                        ? renderRunningToolBox(call.function.name, args, toolGroupContainer, runSessionId)
                        : null;

                    // Tools marked expanded (TOOL_META.expanded or the autoExpand setting) open their
                    // group right away so live content isn't hidden while the tool is running.
                    // Subagents always count: their live parent-card progress is written into the
                    // running box, and a collapsed group hides it for the whole run (a lone
                    // subagent call has no group, so it streams visibly — batching must not
                    // change that). An explicit autoExpand=false setting still wins.
                    if (runningBox && toolGroupContainer) {
                        const earlyAuto = getToolSettingValue(call.function.name, 'autoExpand');
                        if (earlyAuto !== undefined ? !!earlyAuto
                            : !!(matchingTool && matchingTool.expanded) || call.function.name === 'subagent') {
                            toolGroupContainer.classList.remove('collapsed');
                        }
                    }

                    const resObj = await executeTool(call.function.name, args, runSessionId, runningBox);

                    if (runGen.activeController !== iterController || isSuperseded()) {
                        if (runningBox) {
                            if (isSuperseded()) {
                                // Edit / /clear threw this run away: leave no trace in the chat.
                                stopRunningToolBox(runningBox);
                                runningBox.remove();
                            } else if (runningBox.dataset.aborted === 'true') {
                                stopRunningToolBox(runningBox);
                                safeRenderToolCallBox(call.function.name, args, String(resObj.output), true, true, toolGroupContainer, runningBox, runSessionId);
                                markToolGroupFailed(toolGroupContainer, call.function.name, String(resObj.output));
                                finalizeToolGroupResult();
                                runGen.hasNewContent = true;
                                saveSession(runSessionId);
                            } else {
                                stopRunningToolBox(runningBox);
                                runningBox.remove();
                            }
                        }
                        finalizeToolGroupResult();
                        return { call, args, resObj, resStr: String(resObj.output), aborted: true };
                    }

                    const resStr = String(resObj.output);
                    const resIsError = resStr.startsWith('ERROR:');

                    if (resIsError) markToolGroupFailed(toolGroupContainer, call.function.name, resStr);
                    finalizeToolGroupResult();

                    if (!usesToolBox) {
                        if (resStr.trim()) {
                            if (isRunLive()) {
                                const target = toolGroupContainer ? (toolGroupContainer.querySelector('.tool-group-body') || toolGroupContainer) : term;
                                const el = document.createElement('div');
                                el.className = "log-entry md-content";
                                el.innerHTML = normalizeBlockHTML(formatMarkdownSnippet(resStr));
                                target.appendChild(el);
                                smartScroll();
                            } else {
                                print(normalizeBlockHTML(formatMarkdownSnippet(resStr)), "log-entry md-content", runSessionId);
                            }
                        }
                    } else {
                        // Check if tool should be auto-expanded (setting override or TOOL_META.expanded);
                        // never auto-expand a tool that failed.
                        const autoExpandSetting = getToolSettingValue(call.function.name, 'autoExpand');
                        const shouldExpand = resIsError ? false : (autoExpandSetting !== undefined ? !!autoExpandSetting : !!(matchingTool && matchingTool.expanded));

                        if (shouldExpand && toolGroupContainer) {
                            toolGroupContainer.classList.remove('collapsed');
                        }

                        // displayHtml is opt-in, UI-only markup kept separate from resStr so it never reaches the model's context.
                        safeRenderToolCallBox(call.function.name, args, resStr, shouldExpand, resIsError, toolGroupContainer, runningBox, runSessionId, resObj.displayHtml || null, resObj.summary || null);
                    }

                    runGen.hasNewContent = true;
                    return { call, args, resObj, resStr, aborted: false };
                };

                // Defer image user parts until every tool result is committed.
                const pendingImageParts = [];
                const committedIds = new Set();
                // Pushes the "tool" result message(s) for one processSingleCall() outcome.
                const commitCallResult = async ({ call, args, resObj, resStr }) => {
                    runCtx.messages.push({ role: "tool", tool_call_id: call.id, name: call.function.name, content: resStr });
                    committedIds.add(call.id);
                    if (resObj && runModelVision) {
                        const imgs = (resObj.__imagesDataUrls && resObj.__imagesDataUrls.length)
                            ? resObj.__imagesDataUrls
                            : (resObj.__imageDataUrl ? [{ url: resObj.__imageDataUrl }] : []);
                        if (imgs.length) {
                            const content = [];
                            const name = call.function.name;
                            const fp = args.filepath || (args.files && args.files.map(f => f.filepath).join(', ')) || '';
                            let text;
                            if (imgs.length === 1) {
                                text = imgs[0].label || `(Image result from ${name} tool call for ${fp})`;
                            } else {
                                const hasLabels = imgs.some(im => im.label);
                                text = hasLabels
                                    ? `(${imgs.length} image results from ${name} tool call for ${fp}, in order: ${imgs.map((im, i) => `[${i + 1}] ${im.label || `image ${i + 1}`}`).join(', ')})`
                                    : `(${imgs.length} image results from ${name} tool call for ${fp})`;
                            }
                            content.push({ type: "text", text });
                            for (const im of imgs) content.push({ type: "image_url", image_url: { url: im.url } });
                            pendingImageParts.push(...content);
                        }
                    }
                    await saveSession(runSessionId);
                };

                // Group consecutive read-only calls (per getToolIOKind) so they execute in parallel;
                // a write/mixed call always runs alone, never overlapping a neighbor. Batches run in
                // sequence, and results are committed in original call order within/after each batch,
                // so e.g. a write depending on an earlier read never starts before that read finishes,
                // and the transcript sent back to the model always lists results in call order.
                let ci = 0;
                while (ci < toolCalls.length) {
                    if (runGen.activeController !== iterController || isSuperseded()) break;
                    // Pause gate 2: halt before the next tool batch. A tool
                    // already running finishes and its result commits before
                    // this gate is re-checked, preserving call/result pairing.
                    if (typeof window.waitWhilePaused === 'function') {
                        const accepted = await window.waitWhilePaused(runGen);
                        if (!accepted || isSuperseded() || runGen.retryCancelled) { isDone = true; break; }
                    }

                    let batch;
                    if (getToolIOKind(toolCalls[ci].function.name) === 'read') {
                        batch = [toolCalls[ci]];
                        ci++;
                        while (ci < toolCalls.length && getToolIOKind(toolCalls[ci].function.name) === 'read') {
                            batch.push(toolCalls[ci]);
                            ci++;
                        }
                    } else {
                        batch = [toolCalls[ci]];
                        ci++;
                    }

                    const outcomes = batch.length > 1
                        ? await Promise.all(batch.map(processSingleCall))
                        : [await processSingleCall(batch[0])];

                    // A superseded run (edit + resubmit) must not push orphan tool results
                    // into the already-truncated history.
                    if (isSuperseded()) { isDone = true; break; }
                    for (const outcome of outcomes) {
                        await commitCallResult(outcome);
                    }

                    if (outcomes.some(o => o.aborted) || runGen.activeController !== iterController) {
                        isDone = true;
                        break;
                    }
                }
                if (!isSuperseded()) {
                    // Strict OpenAI: every tool_call_id needs a tool message right after the assistant message.
                    for (const call of toolCalls) {
                        if (!committedIds.has(call.id)) {
                            runCtx.messages.push({ role: "tool", tool_call_id: call.id, name: call.function.name, content: "ERROR: Tool call was not executed (run aborted)." });
                        }
                    }
                    // Images go in ONE user message after the whole tool block.
                    if (pendingImageParts.length) {
                        runCtx.messages.push({ role: "user", content: pendingImageParts });
                    }
                    await saveSession(runSessionId);
                }
            } else {
                if (runGen.genFinishReason === 'length') {
                    runCtx.messages.push({
                        role: "user",
                        content: "Your previous response was cut off due to the token limit. Please continue exactly from where you left off."
                    });
                    continue;
                }

                const pendingSubs = window.subagentsCore?.peekPendingCompletions?.(runSessionId) || [];
                if (pendingSubs.length > 0) {
                    const wakeText = window.subagentsCore.formatSubagentCompletions(pendingSubs);
                    runCtx.messages.push({
                        id: genMessageId(),
                        role: "user",
                        content: wakeText,
                        synthetic: true,
                        syntheticKind: 'subagent_wake'
                    });
                    window.subagentsCore.commitPendingCompletions(runSessionId, pendingSubs.map(i => i.id));
                    const noticeHtml = window.subagentsCore.buildWakeNoticeHtml(pendingSubs);
                    if (noticeHtml) print(noticeHtml, '', runSessionId);
                    runGen.hasNewContent = true;
                    await saveSession(runSessionId);
                    continue;
                }

                if (runMode === 'plan' && registry.meta[PLAN_FILE] && isRunLive()) {
                    renderPlanActionCard(assistantText);
                    await openFileTab(PLAN_FILE);
                }
                isDone = true;
                runGen.genEndTime = performance.now();
                if (!runGen.genFinishReason) runGen.genFinishReason = 'stop';
                finishTurn(); renderGenStats(runSessionId);
                await saveSession(runSessionId);
                break;
            }

        } catch(e) {
            stopSpinner(runSessionId);
            if (runGen.thinkingTimerInterval) {
                clearInterval(runGen.thinkingTimerInterval);
                runGen.thinkingTimerInterval = null;
            }
            if (runGen.pendingToolDiv) {
                runGen.pendingToolDiv.remove();
                runGen.pendingToolDiv = null;
            }
            if (streamDiv) {
                attachAssistantCopyAction(streamDiv, assistantText);
            }

            runGen.genEndTime = performance.now();
            if (e.name === 'AbortError') {
                runGen.genFinishReason = 'abort';
                finishTurn(); renderGenStats(runSessionId);
                break;
            }

            const errMsg = String(e.message || '');
            const isJsonError = errMsg.includes("Failed to parse tool call") || 
                                errMsg.includes("json.exception") || 
                                errMsg.includes("missing closing quote");

            if (isJsonError) {
                runGen.genFinishReason = 'error';
                const recoveryMsg = "SYSTEM: Your tool call generated invalid JSON and was rejected by the server. This usually happens when trying to edit too many lines at once, causing the JSON string to be truncated mid-generation. Please try again using a smaller, more surgical edit.";

                print(`<div class="tool-box error-box done-box">
                    <div class="tool-box-header" style="cursor:default">
                        <span class="icon" style="width:14px"></span>
                        <span class="tool-badge custom-tool">syntax error</span>
                        <span class="tool-summary">Tool call JSON truncated</span>
                        <span class="icon" style="font-size:14px; color:var(--red); margin-left:auto;">error</span>
                    </div>
                    <div class="tool-box-body">
                        <div class="tool-output-text error-output-text">${escapeHTML(errMsg)}</div>
                    </div>
                </div>`, "", runSessionId);

                runCtx.messages.push({
                    role: "assistant",
                    content: assistantText || "(Attempted a tool call but failed due to truncated JSON)",
                    _meta: { runSeq: mySeq, model, provider: providerName, tstart: turnStartMs }
                });
                runCtx.messages.push({
                    role: "user",
                    content: recoveryMsg
                });
                runGen.hasNewContent = true;

                finishTurn(); renderGenStats(runSessionId);
                saveSession(runSessionId);
                break;
            }

            // Overflow recovery (mirrors subagents' _recoverContextOverflow),
            // split by cause:
            //  - 'chars' (local char cap): base64 images inflate request size
            //    far beyond token usage. Elide older images first (keep 4, then
            //    0); compress only as a last resort AND only when
            //    compress-enabled is on. Never compress a char trip when the
            //    user turned auto-compression off.
            //  - 'context' (provider 413 / context-length): compress first,
            //    then elide images progressively.
            // Only after 2 failed recovery attempts does an overflow go fatal.
            if (e && e.overflowish && assistantText === "" && !runGen.retryCancelled && (runGen.overflowRetries || 0) < 2) {
                runGen.overflowRetries = (runGen.overflowRetries || 0) + 1;
                const attempt = runGen.overflowRetries;
                const compressAllowed = AppConfig.get('compress-enabled', 'true') !== 'false';
                if (e.overflowish === 'chars') {
                    if (attempt === 1) runGen.overflowElideKeep = 4;
                    else {
                        if (runModelVision) runGen.overflowElideKeep = 0;
                        if (compressAllowed) {
                            try { await compressContext(runSessionId, { silent: false, manual: false }); }
                            catch (ce) { console.warn('Overflow recovery compression failed:', ce); }
                        }
                    }
                    if (isRunLive()) print(`Request too large (chars) — eliding older images (attempt ${attempt} of 2) — retrying…`, '', runSessionId);
                } else {
                    try { await compressContext(runSessionId, { silent: false, manual: false }); }
                    catch (ce) { console.warn('Overflow recovery compression failed:', ce); }
                    if (attempt === 1) runGen.overflowElideKeep = 4;
                    else if (runModelVision) runGen.overflowElideKeep = 0;
                    if (isRunLive()) print(`Context was trimmed to fit the model window (attempt ${attempt} of 2) — retrying…`, '', runSessionId);
                }
                if (runGen.activeController === iterController) runGen.activeController = null;
                continue;
            }

            const isRetryable = !!(e && e.retryable === true);
            if (isRetryable && assistantText === "" && !runGen.retryCancelled && runGen.retryAttempt < MAX_NETWORK_RETRIES) {
                runGen.retryAttempt++;
                const delayMs = 5000 * Math.pow(2, runGen.retryAttempt - 1);
                await waitForRetry(delayMs, runGen.retryAttempt, errMsg, runSessionId);
                if (runGen.retryCancelled) {
                    runGen.genFinishReason = 'abort';
                    finishTurn(); renderGenStats(runSessionId);
                    break;
                }
                // Reconnect with whatever model is selected now, in case the user
                // switched models while we were waiting.
                {
                    if (typeof ensureModelAndUISynced === 'function') ensureModelAndUISynced(runSessionId);
                    const cur = getCurrentModelInfo(runSessionId);
                    if (cur.url && cur.model) {
                        apiUrl = cur.url; model = cur.model; apiKey = cur.key; runModelVision = cur.vision; useProxy = !!cur.useProxy;
                        activeTools = getToolsForMode(runMode, !!runModelVision);
                        currentSystemPrompt = buildDynamicSystemPrompt(runMode, activeTools.map(t => t.function.name));
                        if (runModeSession) runModeSession.systemPrompt = currentSystemPrompt;
                    }
                }
                if (runGen.activeController === iterController) runGen.activeController = null;
                continue;
            }

            clearRetryStatus(runSessionId);
            runGen.genFinishReason = 'error';
            const gaveUp = isRetryable && runGen.retryAttempt >= MAX_NETWORK_RETRIES ? ` (gave up after ${MAX_NETWORK_RETRIES} retries)` : '';
            print(`[error] ${escapeHTML(e.message)}${gaveUp}`, "red", runSessionId);
            finishTurn(); renderGenStats(runSessionId);
            saveSession(runSessionId);
            break;
        }
        if (isSuperseded()) break;
        if (runGen.activeController === iterController) runGen.activeController = null;
        runGen.retryAttempt = 0;
        runGen.overflowElideKeep = null;
    }

    // Superseded by a newer run on this session: leave shared state/UI to that run.
    if (isSuperseded()) {
        settleRun();
        deferSteerRequestsToQueue(runSessionId, mySeq);
        return;
    }

    runGen.isRunning = false;
    if (typeof window.releasePauseWaiters === 'function') window.releasePauseWaiters(runGen);
    if (isRunLive()) updatePromptSendButton();
    runGen.currentPromptContext = null;
    stopSpinner(runSessionId);
    if (isRunLive()) removeAllSkipThinkingButtons();
    if (runGen.thinkingTimerInterval) {
        clearInterval(runGen.thinkingTimerInterval);
        runGen.thinkingTimerInterval = null;
    }
    if (runGen.pendingToolDiv) {
        runGen.pendingToolDiv.remove();
        runGen.pendingToolDiv = null;
    }
    if (runGen.currentAssistantDiv) {
        attachAssistantCopyAction(runGen.currentAssistantDiv, runGen.currentAssistantDiv.innerText);
    }
    if (runGen.genStartTime && !runGen.genEndTime) {
        runGen.genEndTime = performance.now();
        if (!runGen.genFinishReason) runGen.genFinishReason = runGen.activeController ? 'abort' : null;
        finishTurn(); renderGenStats(runSessionId);
    }
    await saveSession(runSessionId);
    if (isRunLive()) focusPrompt();
    // A run that ended without another model iteration cannot consume steering.
    // Move those items to the visible FIFO queue instead of silently dropping them.
    const deferredSteering = deferSteerRequestsToQueue(runSessionId, mySeq);
    if (deferredSteering.length && isRunLive()) {
        showToast('No further safe step occurred; steering was queued for the next turn', 'info');
    }
    if (typeof window.captureWorkspaceSnapshotForSession === 'function') {
        const snapPromise = window.captureWorkspaceSnapshotForSession(runSessionId);
        if (hasPendingControlInput(runSessionId)) await snapPromise;
    }
    // Settle before starting the next queued turn. The next run may replace the
    // shared gen state, so no idle callback may run after this handoff.
    settleRun();
    if (runGen.runSeq === mySeq && !isSessionRunning(runSessionId)) {
        Promise.resolve(drainQueuedPrompt(runSessionId, mySeq)).catch(error => {
            console.warn('Queued turn failed:', error);
            if (isRunLive()) renderQueuedPromptBanner();
        });
    }
    if (isRunLive()) renderQueuedPromptBanner();
    if (runGen.runSeq === mySeq) window.subagentsCore?.onSessionIdleChanged?.(runSessionId);
    } catch (error) {
        if (!isSuperseded()) runGen.isRunning = false;
        if (typeof window.releasePauseWaiters === 'function') window.releasePauseWaiters(runGen);
        settleRun();
        // Mirror the normal exit: never strand steering/queued items on a
        // throw. Defer unconsumed steering first, then drain one queued turn.
        if (!isSuperseded() && runGen.runSeq === mySeq) {
            try {
                deferSteerRequestsToQueue(runSessionId, mySeq);
                if (!isSessionRunning(runSessionId) && typeof window.drainQueuedPrompt === 'function') {
                    window.drainQueuedPrompt(runSessionId, mySeq);
                }
            } catch (flushError) {
                console.warn('Pending-control flush after run error failed:', flushError);
            }
        }
        throw error;
    }
}

// --- AST_EXPORTS_START ---
window.runTask = runTask;
// --- AST_EXPORTS_END ---
