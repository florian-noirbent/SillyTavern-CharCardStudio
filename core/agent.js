/**
 * CharCardStudio v4.0.0 — Agent Core
 * 
 * The agent loop: builds prompts, calls the LLM, parses tool calls,
 * executes tools, and returns the final response to the chat UI.
 * 
 * Flow: user message → system prompt + history → generateRaw → parse tools →
 *       execute tools → re-prompt (max 8 iterations) → final prose response
 */

import { getSession, addMessage, updateSession } from './session.js';
import { runCancellableGeneration, generateText } from './silent-generation.js';
import { parseToolCalls, stripToolCallBlocks } from './tools-fallback.js';
import { executeToolCall } from './tools.js';
import { buildSystemPrompt, TOOL_REMINDER } from '../prompts/phase-instructions.js';
import { CHOICES_TURN_REMINDER } from '../prompts/identity.js';
import { CHOICES_TOOL, normalizeChoices, choicesToToolCall, stripChoicesMarker, stripStudioNote, extractListChoices, removeListLines } from './choices.js';

const DEBUG = false;
const log = (...args) => DEBUG && console.log(...args);

const MAX_ITERATIONS = 8;

// Tools that only write/stage something. Choices offered in the same reply as
// these end the turn; with any other (read/audit/search) tool the model has
// not seen the results yet, so the choices are dropped and the loop goes on.
const WRITE_TOOLS = new Set([
  'ccs_write_field', 'ccs_update_pillar', 'ccs_batch_pillars', 'ccs_switch_phase',
  'ccs_create_lore_entry', 'ccs_update_lore_entry', 'ccs_delete_lore_entry',
  'ccs_resolve_conflict', 'ccs_update_memory', 'ccs_submit_review', 'ccs_set_card_type',
  'ccs_set_platform', 'ccs_write_brief', 'ccs_write_lore_plan', 'ccs_optimize_tokens',
  'ccs_generate_avatar_prompt',
]);
const MAX_HISTORY_MESSAGES = 30;
const TOOL_RESULT_TRIM_THRESHOLD = 200;
const KEEP_RECENT = 15;          // messages kept when summarizing history
const SUMMARIZE_CHAR_THRESHOLD = 40000; // ~10,500 tokens — triggers summarization

// ─── Public API ─────────────────────────────────────────────────────────────

/**
 * Initialize the agent and wire it to the chat UI.
 * Called once at extension startup.
 */
export function initAgent(setOnSendCallback) {
  setOnSendCallback(handleUserMessage);
  log('[CCS] Agent initialized — onSend callback registered.');
}

/**
 * Handle a user message — runs the full agent loop.
 * This is the callback registered with ui/chat.js.
 * @param {string} text - User's message text
 * @param {object} callbacks - { appendAssistantMessage, renderDraft, setTyping, setToolStatus, clearToolStatus }
 */
export async function handleUserMessage(text, callbacks) {
  const { appendAssistantMessage, renderDraft, setTyping, setToolStatus, clearToolStatus } = callbacks;
  
  log('[CCS] handleUserMessage called:', text.substring(0, 80));
  log('[CCS] Callbacks received:', {
    hasAppendMsg: typeof appendAssistantMessage === 'function',
    hasRenderDraft: typeof renderDraft === 'function',
    hasSetTyping: typeof setTyping === 'function',
  });

  const session = getSession();
  if (!session) {
    console.warn('[CCS] No active session');
    appendAssistantMessage('No session active. Select a character in SillyTavern, or switch to Persona mode to design your own persona.');
    return;
  }

  setTyping(true, 'Thinking...');

  try {
    await runCancellableGeneration({
      name: 'agent-response',
      run: async (signal) => {
        await _agentLoop(text, session, signal, callbacks);
      },
    });
  } catch (err) {
    if (err.name === 'AbortError' || err.message?.includes('abort') || err.message?.includes('cancel')) {
      log('[CCS] Generation cancelled by user.');
      appendAssistantMessage('*Generation cancelled.*');
    } else {
      console.error('[CCS] Agent error:', err);
      appendAssistantMessage(`Something went wrong: ${err.message}\n\nPlease try again.`);
    }
  } finally {
    setTyping(false);
    log('[CCS] Agent turn complete.');
  }
}

// ─── Agent Loop ─────────────────────────────────────────────────────────────

async function _agentLoop(userText, session, signal, callbacks) {
  const { appendAssistantMessage, renderDraft, setTyping, setToolStatus, clearToolStatus } = callbacks;

  // Capture the session identity: if the user switches Character/Persona or
  // changes character mid-generation, results must not land in the new session.
  const sessionId = session?.characterAvatar;
  const sessionChanged = () => getSession()?.characterAvatar !== sessionId;

  // Build the full system prompt once (stable prefix + dynamic suffix).
  // On subsequent tool-call iterations we rebuild ONLY the dynamic suffix
  // (session context, brief, lorebook, memory) to maximise prompt cache hits.
  const systemPrompt = await buildSystemPrompt(session);
  log('[CCS] System prompt built:', systemPrompt.length, 'chars');

  // Cache the stable prefix length so we can splice a fresh dynamic suffix later.
  // We detect it via the ━━━ SESSION CONTEXT ━━━ separator.
  const dynSepMarker = '\n\n━━━ SESSION CONTEXT ━━━';
  const prefixEnd = systemPrompt.indexOf(dynSepMarker);
  const stablePrefix = prefixEnd >= 0 ? systemPrompt.slice(0, prefixEnd) : systemPrompt;

  // Assemble message history for the LLM
  const messages = _buildMessageArray(systemPrompt, session);
  log('[CCS] Message array built:', messages.length, 'messages');

  let lastReasoning = '';
  let finalResponseText = '';
  let toolIterationCount = 0; // track how many tool-call rounds we've done
  const recentCallSigs = []; // GAP 8: stuck-loop detection — last N call signatures
  const toolsUsedThisTurn = []; // GAP 7: tool metadata for session message
  let offeredChoices = null;    // ccs_offer_choices result (ends the turn)
  let fallbackQuestion = '';    // question of an invalid ccs_offer_choices call (last resort)

  for (let iteration = 0; iteration < MAX_ITERATIONS; iteration++) {
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    if (sessionChanged()) break; // user switched session: stop this turn

    log(`[CCS] === Iteration ${iteration + 1}/${MAX_ITERATIONS} ===`);

    // On iterations 2+: refresh only the dynamic suffix of the system prompt.
    // The stable prefix (identity, field knowledge, phase, tools) is unchanged.
    if (iteration > 0) {
      setTyping(true, `Working... (step ${iteration + 1})`);
      try {
        const freshDynamic = await buildSystemPrompt(session, { dynamicOnly: true });
        // freshDynamic starts with "\n━━━ SESSION CONTEXT ━━━...".
        // Add an extra \n so the reconstructed prompt matches the original
        // stablePrefix + '\n' + '\n━━━ SESSION CONTEXT...' = two newlines = blank line separator.
        messages[0] = { role: 'system', content: stablePrefix + '\n' + freshDynamic };
        log('[CCS] Refreshed dynamic suffix, total prompt:', messages[0].content.length, 'chars');
      } catch (err) {
        console.warn('[CCS] Failed to refresh dynamic suffix:', err.message);
      }
    }

    // Trim old tool results before sending to LLM to reduce token bloat
    const trimmedMessages = _trimToolHistory(messages);

    // GAP 3: Estimate context size from char count (generateRaw doesn't return token counts).
    // Trigger early background summarization if context is getting large.
    const contextCharCount = trimmedMessages.reduce((sum, m) => sum + (m.content?.length || 0), 0);
    log(`[CCS] Context estimate: ~${Math.round(contextCharCount / 3.8)} tokens (${contextCharCount} chars)`);
    if (iteration === 0 && contextCharCount > 50000) {
      const history = getSession()?.messages || [];
      log('[CCS] Large context detected — triggering background summarization');
      _autoSummarize(history, KEEP_RECENT).catch(() => {});
    }

    // Call the LLM
    const response = await _callLLM(trimmedMessages, signal);

    // Check abort after LLM returns
    if (signal.aborted) {
      log(`[CCS] Generation aborted by user after LLM call at iteration ${iteration + 1}`);
      break;
    }
    log('[CCS] LLM response received:', {
      textLength: response.text?.length || 0,
      hasReasoning: !!response.reasoning,
      textPreview: (response.text || '').substring(0, 120),
    });
    
    // Extract reasoning if present
    if (response.reasoning) {
      lastReasoning = response.reasoning;
    }

    const responseText = response.text || '';

    // Handle empty response
    if (!responseText.trim()) {
      console.warn('[CCS] Empty response from LLM');
      if (iteration < MAX_ITERATIONS - 1) {
        messages.push({
          role: 'user',
          content: '[System: Your last response was empty. Please provide your response now.]'
        });
        continue;
      }
      finalResponseText = lastReasoning 
        ? 'I processed your request but had trouble formulating a response. Could you rephrase?'
        : 'I wasn\'t able to generate a response. Please try again.';
      break;
    }

    // Parse for tool calls
    const { toolCalls, prose } = parseToolCalls(responseText);
    log('[CCS] Parse result:', {
      toolCallCount: toolCalls.length,
      tools: toolCalls.map(t => t.name),
      proseLength: prose.length,
    });

    // ccs_offer_choices is UI-only: never executed as a tool. It ends the turn
    // (after any other tools in the same response have run without errors).
    const choiceCall = toolCalls.find(c => c.name === CHOICES_TOOL);
    const runCalls = toolCalls.filter(c => c.name !== CHOICES_TOOL);
    let pendingChoices = null;
    let choiceError = '';
    if (choiceCall) {
      pendingChoices = normalizeChoices(choiceCall.parameters);
      if (!pendingChoices) {
        console.warn('[CCS] Invalid ccs_offer_choices call:', choiceCall.parameters);
        const q = choiceCall.parameters?.question;
        if (typeof q === 'string' && q.trim()) fallbackQuestion = q.trim();
        choiceError = 'Error: ccs_offer_choices needs "options": an array of at least 2 items like {"label": "...", "reply": "..."}. Nothing was shown to the user. Call it again with valid options.';
      }
    }

    if (runCalls.length === 0 && choiceError) {
      // Only an invalid choices call: tell the model and let it retry.
      if (prose.trim()) finalResponseText = prose;
      messages.push({ role: 'assistant', content: responseText });
      messages.push({ role: 'user', content: `━━━ TOOL RESULTS ━━━\n[Tool: ${CHOICES_TOOL}]\n${choiceError}\n━━━ END RESULTS ━━━` });
      continue;
    }

    if (runCalls.length === 0) {
      if (pendingChoices) offeredChoices = pendingChoices;
      // No (other) tool calls — this is the final prose response
      log('[CCS] No tool calls — final prose response.');
      finalResponseText = choiceCall ? prose : responseText;
      break;
    }

    // Execute tool calls
    messages.push({ role: 'assistant', content: responseText });

    const toolResultParts = [];
    let anyToolError = false;
    for (const call of runCalls) {
      if (sessionChanged()) break; // never run tools against a different session
      log(`[CCS] Executing tool: ${call.name}`, JSON.stringify(call.parameters).substring(0, 200));

      // GAP 8: Stuck-loop detection — break if the exact same call has been made 3+ times
      const sig = `${call.name}:${JSON.stringify(call.parameters)}`;
      const sigCount = recentCallSigs.filter(s => s === sig).length;
      if (sigCount >= 2) {
        log(`[CCS] Stuck-loop detected: ${call.name} called identically ${sigCount + 1} times — breaking`);
        toolResultParts.push(
          `[System: Tool "${call.name}" was called with identical parameters ${sigCount + 1} times in a row. ` +
          `Stopping this repeated call. Please proceed with your response using the information already obtained.`
        );
        continue;
      }
      recentCallSigs.push(sig);
      if (recentCallSigs.length > 12) recentCallSigs.shift(); // keep bounded

      // Show tool activity in context bar
      if (setToolStatus) setToolStatus(call.name);
      setTyping(true, `Running ${call.name}...`);

      const { result, draft } = await executeToolCall(call);
      log(`[CCS] Tool ${call.name} result:`, result.substring(0, 150));

      // GAP 7: Track tool names used this turn for session metadata
      toolsUsedThisTurn.push(call.name);

      // Clear tool badge after execution
      if (clearToolStatus) clearToolStatus();

      toolResultParts.push(`[Tool: ${call.name}]\n${result}`);
      if (/^\s*Error\b/i.test(result)) anyToolError = true;

      // Check abort after each tool execution
      if (signal.aborted) {
        log(`[CCS] Generation aborted by user during tool execution at iteration ${iteration + 1}`);
        break;
      }

      // If this produced a draft, notify the UI
      if (draft) {
        log(`[CCS] 🎯 Draft produced! id=${draft.id} field=${draft.field} tokens=${draft.tokenCount}`);
        try {
          renderDraft(draft);
          log('[CCS] renderDraft callback called successfully.');
        } catch (renderErr) {
          console.error('[CCS] renderDraft FAILED:', renderErr);
        }
      } else {
        log(`[CCS] Tool ${call.name} returned no draft.`);
      }
    }

    // If we were aborted mid-tool-execution, break out
    if (signal.aborted) break;

    toolIterationCount++;

    // GAP 2: Structured tool result block — clear delimiter prevents model from
    // misinterpreting tool results as user messages in the conversation history.
    // Only inject TOOL_REMINDER on the first tool iteration.
    let toolResultMessage = `━━━ TOOL RESULTS ━━━\n${toolResultParts.join('\n\n')}\n━━━ END RESULTS ━━━`;
    if (toolIterationCount === 1) {
      toolResultMessage += '\n\n' + TOOL_REMINDER;
    }
    // Keep the choices rule next to the point where the model writes its final reply
    toolResultMessage += '\n\n' + CHOICES_TURN_REMINDER;
    messages.push({ role: 'user', content: toolResultMessage });

    // If there was prose alongside the tool calls, save it
    if (prose.trim()) {
      finalResponseText = prose;
    }

    // Choices offered together with other tools: if every tool succeeded,
    // the prose and choices stand and the user answers now. If a tool failed
    // (or the choices were invalid), drop the choices and let the model see
    // the results and offer again.
    if (choiceCall) {
      const onlyWrites = runCalls.every(c => WRITE_TOOLS.has(c.name));
      if (pendingChoices && !anyToolError && onlyWrites) {
        offeredChoices = pendingChoices;
        break;
      }
      const note = choiceError
        || (anyToolError
          ? 'Not shown to the user: a tool above failed. Fix or explain it, then offer choices again (ccs_offer_choices as the last tool_call of your reply).'
          : 'Not shown to the user yet: the results above are new to you. Use them, then offer choices (ccs_offer_choices as the last tool_call of your reply).');
      messages[messages.length - 1].content += `\n\n[Tool: ${CHOICES_TOOL}]\n${note}`;
      finalResponseText = ''; // the prose was written before the failure was known
    }
  }

  // Clean final response
  let cleanResponse = stripStudioNote(stripChoicesMarker(stripToolCallBlocks(finalResponseText))).trim();
  // Choices with no prose: show the question as the message text.
  if (!cleanResponse && offeredChoices) {
    cleanResponse = offeredChoices.question || 'Pick one:';
  }
  // Last resort: an invalid choices call that was never fixed — show its question.
  if (!cleanResponse && fallbackQuestion) cleanResponse = fallbackQuestion;
  log('[CCS] Final response:', cleanResponse.length, 'chars, reasoning:', !!lastReasoning);

  if (cleanResponse && sessionChanged()) {
    console.warn('[CCS] Session changed during generation — reply discarded.');
  } else if (cleanResponse) {
    const meta = {};
    if (lastReasoning) meta.reasoning = lastReasoning;
    // GAP 7: Store which tools were used this turn — non-intrusive metadata for session history
    if (toolsUsedThisTurn.length > 0) {
      meta.toolsUsed = [...new Set(toolsUsedThisTurn)]; // deduplicated
      meta.toolRounds = toolIterationCount;
    }
    if (offeredChoices) meta.choices = offeredChoices;
    // Model asked in prose with a list of options: keep them as choices, so
    // they are stored with the message and replayed as a tool call in history.
    else {
      const listChoices = extractListChoices(cleanResponse);
      if (listChoices) meta.choices = listChoices;
    }

    const assistantMsg = {
      role: 'assistant',
      content: cleanResponse,
      timestamp: Date.now(),
      meta,
    };
    addMessage(assistantMsg);
    log('[CCS] Message added to session:', assistantMsg.id || '(auto-id)');
    
    appendAssistantMessage(cleanResponse, meta);
    log('[CCS] appendAssistantMessage callback called.');
  } else {
    console.warn('[CCS] No final response to display (cleanResponse empty).');
  }
}

// ─── Message Assembly ───────────────────────────────────────────────────────

/**
 * History text for one message. Assistant turns that offered choices are
 * replayed the way a model emits them — prose followed by the
 * ccs_offer_choices <tool_call> — so the model keeps seeing itself use the
 * tool (a history of prose-only turns teaches it to stop calling it).
 * Works for old sessions too: meta.choices has the same shape.
 */
function _historyContent(msg) {
  if (msg.role === 'user' || !msg.meta?.choices?.options?.length) return msg.content;
  let prose = stripStudioNote(stripChoicesMarker(String(msg.content || '')));
  // Options detected from a prose list: cut the list, the tool call carries it
  if (msg.meta.choices.source === 'list') prose = removeListLines(prose, msg.meta.choices);
  return `${prose.trim()}\n\n${choicesToToolCall(msg.meta.choices)}`;
}

/** The per-turn choices reminder, added to the latest user turn (not stored). */
function _withTurnReminder(content) {
  return `${content}\n\n[Studio note: ${CHOICES_TURN_REMINDER}]`;
}

function _buildMessageArray(systemPrompt, session) {
  const messages = [{ role: 'system', content: systemPrompt }];

  const history = getSession()?.messages || [];

  // GAP 9: Use character-count (not message-count) to decide when to summarise.
  // message-count is a crude proxy — a 15-msg session with full ccs_read_field
  // results can dwarf a 30-msg session of short replies.
  // ~40,000 chars ≈ 10,500 tokens (chars / 3.8).
  const totalHistoryChars = history.reduce((sum, m) => sum + (m.content?.length || 0), 0);
  const shouldSummarize = totalHistoryChars > SUMMARIZE_CHAR_THRESHOLD;

  if (shouldSummarize && session?.autoSummary) {
    // Inject stored summary as context
    messages.push({
      role: 'user',
      content: `[Previous conversation summary: ${session.autoSummary}]`,
    });
    // Only include recent messages
    const recent = history.slice(-KEEP_RECENT);
    for (const msg of recent) {
      const role = msg.role === 'user' ? 'user' : 'assistant';
      messages.push({ role, content: _historyContent(msg) });
    }
  } else {
    // Normal: include all history up to MAX_HISTORY_MESSAGES
    const recent = history.slice(-MAX_HISTORY_MESSAGES);
    for (const msg of recent) {
      const role = msg.role === 'user' ? 'user' : 'assistant';
      messages.push({ role, content: _historyContent(msg) });
    }
  }

  // Per-turn reminder on the latest user message (sent to the model only)
  for (let i = messages.length - 1; i > 0; i--) {
    if (messages[i].role === 'user') {
      messages[i] = { ...messages[i], content: _withTurnReminder(messages[i].content) };
      break;
    }
    if (messages[i].role === 'assistant') break;
  }

  // Trigger background summarization when:
  // (a) history is large enough, AND
  // (b) no summary exists yet, OR >= 8,000 new chars since last summary
  const charsSinceLastSummary = totalHistoryChars - (session?.autoSummaryCharCount || 0);
  if (shouldSummarize && (!session?.autoSummary || charsSinceLastSummary >= 8000)) {
    _autoSummarize(history, KEEP_RECENT).catch(err =>
      console.warn('[CCS] Auto-summarize failed:', err.message)
    );
  }

  return messages;
}

/**
 * Auto-summarize old messages and store in session.autoSummary.
 * Runs in background (does not block the agent loop).
 */
let _summarizeInFlight = false; // only one background summarization at a time

async function _autoSummarize(history, keepRecent) {
  const session = getSession();
  if (!session) return;
  // Guard: this is fired (un-awaited) from both _buildMessageArray and the
  // agent loop on every send once history is large. With a slow API the calls
  // stacked up as parallel generations; skip while one is already running.
  if (_summarizeInFlight) return;
  _summarizeInFlight = true;
  try {
    await _autoSummarizeNow(session, history, keepRecent);
  } finally {
    _summarizeInFlight = false;
  }
}

async function _autoSummarizeNow(session, history, keepRecent) {

  const oldMessages = history.slice(0, -keepRecent);
  let contentToSummarize = '';
  const lastSummary = session.autoSummary || '';

  if (lastSummary) {
    // Incremental: summarize previous summary + new unseen messages
    contentToSummarize += `Previous Summary: ${lastSummary}\n\n`;
    const lastCharCount = session.autoSummaryCharCount || 0;
    // Approximate: find messages whose cumulative chars exceed the last saved count
    let cumChars = 0;
    const newMessages = [];
    for (const m of history.slice(0, -keepRecent)) {
      cumChars += (m.content?.length || 0);
      if (cumChars > lastCharCount) newMessages.push(m);
    }
    const condensedNew = newMessages
      .filter(m => m.role === 'user' || m.role === 'ai' || m.role === 'assistant')
      .map(m => `${m.role === 'user' ? 'User' : 'AI'}: ${m.content.substring(0, 200)}`)
      .join('\n');
    if (!condensedNew.trim()) return; // No new messages to summarize
    contentToSummarize += `New Messages to incorporate:\n${condensedNew}`;
  } else {
    contentToSummarize = oldMessages
      .filter(m => m.role === 'user' || m.role === 'ai' || m.role === 'assistant')
      .map(m => `${m.role === 'user' ? 'User' : 'AI'}: ${m.content.substring(0, 200)}`)
      .join('\n');
  }

  if (!contentToSummarize.trim()) return;

  try {
    const summary = await generateText(
      [
        { role: 'system', content: 'Summarize the conversation history concisely in 2-4 sentences. Focus on key decisions, character details, and context. If a previous summary is provided, integrate the new messages into it to produce a single, updated summary.' },
        { role: 'user', content: contentToSummarize.substring(0, 4000) },
      ],
      { name: 'ccs-auto-summarize' }
    );

    if (summary && summary.trim()) {
      // Save autoSummaryCharCount: total chars processed so far (history minus keepRecent)
      const processedChars = history.slice(0, -keepRecent).reduce((sum, m) => sum + (m.content?.length || 0), 0);
      await updateSession({
        autoSummary: summary.trim(),
        autoSummaryCharCount: processedChars,
      });
      log('[CCS] Incremental auto-summary saved:', summary.substring(0, 100));
    }
  } catch (err) {
    console.warn('[CCS] Auto-summarize error:', err.message);
  }
}

// ─── Tool History Trimming ──────────────────────────────────────────────────

/**
 * Trim old tool result messages to reduce token bloat.
 * 
 * Each tool iteration adds 2 messages (AI response + tool result). After 5
 * iterations, that's 10 extra messages, often including full card content
 * (3800+ chars per ccs_read_field). The LLM already consumed these — sending
 * them again wastes tokens.
 * 
 * Strategy:
 * - System message (index 0): always keep in full
 * - Real user messages: always keep in full
 * - Assistant messages: always keep in full (they contain the AI's reasoning)
 * - Tool result messages: truncate OLD ones to 200 chars; keep the LATEST in full
 * 
 * Tool results are identified by content starting with '━━━ TOOL RESULTS' (new format)
 * or '[Tool Result for' (old format — kept for backward compat with existing sessions).
 * This works on a COPY — the original messages array is not mutated.
 */
function _trimToolHistory(messages) {
  // Find all tool result indices — match both new structured format and legacy format
  const toolResultIndices = [];
  for (let i = 0; i < messages.length; i++) {
    const c = messages[i].content;
    if (messages[i].role === 'user' && (c?.startsWith('━━━ TOOL RESULTS') || c?.startsWith('[Tool Result for'))) {
      toolResultIndices.push(i);
    }
  }

  // Nothing to trim if there are 0 or 1 tool results
  if (toolResultIndices.length <= 1) return messages;

  // The last tool result index should be kept in full
  const lastToolResultIdx = toolResultIndices[toolResultIndices.length - 1];
  let totalCharsRemoved = 0;

  // Build a shallow copy with old tool results truncated
  const trimmed = messages.map((msg, idx) => {
    if (toolResultIndices.includes(idx) && idx !== lastToolResultIdx) {
      const original = msg.content;
      if (original.length > TOOL_RESULT_TRIM_THRESHOLD) {
        const truncated = original.substring(0, TOOL_RESULT_TRIM_THRESHOLD)
          + `\n[...truncated, ${original.length} chars total]`;
        totalCharsRemoved += original.length - truncated.length;
        return { ...msg, content: truncated };
      }
    }
    return msg;
  });

  if (totalCharsRemoved > 0) {
    log(`[CCS] Trimmed tool history: ${messages.length} messages, removed ~${totalCharsRemoved} chars from ${toolResultIndices.length - 1} old tool result(s)`);
  }

  return trimmed;
}

// ─── LLM Generation ────────────────────────────────────────────────────────

/**
 * Call the LLM via silent-generation.js.
 * 
 * NOTE on reasoning: Many "thinking" models (GLM-4.7, DeepSeek, o1) return
 * their reasoning in a separate `reasoning` field of the API response object,
 * NOT in <think> tags within the content. ST's `generateRaw` discards this
 * field and returns only the content string. To display reasoning from these
 * models, we would need `generateRawData` which returns the full response.
 * For now, we only extract <think> tags from content (works with models that
 * embed reasoning in the content field).
 */
async function _callLLM(messages, signal) {
  log('[CCS] Calling LLM with', messages.length, 'messages');
  
  let text = await generateText(messages, {
    name: 'ccs-agent',
    signal,
  });

  let reasoning = '';

  // Extract reasoning from <think> tags if present
  const thinkMatch = text.match(/<think>([\s\S]*?)<\/think>/);
  if (thinkMatch) {
    reasoning = thinkMatch[1].trim();
    text = text.replace(/<think>[\s\S]*?<\/think>/, '').trim();
    log('[CCS] Extracted <think> reasoning:', reasoning.length, 'chars');
  }

  return { text, reasoning };
}
