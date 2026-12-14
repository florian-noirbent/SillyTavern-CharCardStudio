/**
 * Character Card Studio — core/choices.js
 *
 * Clickable answer options ("choices") attached to an assistant message.
 *
 * Primary path: the model calls the ccs_offer_choices tool
 *   <tool_call>{"name":"ccs_offer_choices","parameters":{"question":"...",
 *     "options":[{"label":"...","reply":"..."}], "allow_multiple":false}}</tool_call>
 * The agent loop intercepts it (it is never sent to executeToolCall), ends the
 * turn, and stores the normalized result in message.meta.choices.
 *
 * Fallback: if a reply ends with a short numbered/lettered list after a
 * question, extractListChoices() turns that list into options at render time.
 *
 * Pure functions only (no DOM), so agent.js and ui/choices.js can share them.
 */

export const CHOICES_TOOL = 'ccs_offer_choices';

const MAX_OPTIONS = 8;
const MAX_LABEL = 120;
const MAX_REPLY = 600;

function _clean(str, max) {
    return String(str ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** Strip light markdown (bold/italic/code) from a list item. */
function _stripMd(str) {
    return String(str ?? '')
        .replace(/\*\*(.+?)\*\*/g, '$1')
        .replace(/__(.+?)__/g, '$1')
        .replace(/(^|\s)[*_](\S.*?\S|\S)[*_](?=\s|$|[.,;:!?])/g, '$1$2')
        .replace(/`([^`]+)`/g, '$1');
}

/**
 * Normalize ccs_offer_choices parameters (models are sloppy: options may be
 * strings, a comma string, or objects with text/value/description keys).
 * @param {object} params
 * @returns {{question: string, options: Array<{label: string, reply: string}>, allowMultiple: boolean, source: 'tool'}|null}
 */
export function normalizeChoices(params) {
    if (!params || typeof params !== 'object') return null;
    let raw = params.options ?? params.choices ?? [];
    if (typeof raw === 'string') {
        try { raw = JSON.parse(raw); } catch (_) { raw = raw.split(/\n|;|\|/); }
    }
    if (!Array.isArray(raw)) return null;

    const seen = new Set();
    const options = [];
    for (const item of raw) {
        let label = '';
        let reply = '';
        const isText = v => typeof v === 'string' || typeof v === 'number';
        if (isText(item)) {
            label = String(item);
        } else if (item && typeof item === 'object') {
            label = [item.label, item.text, item.title, item.name, item.value].find(isText) ?? '';
            reply = [item.reply, item.value, item.message, item.description].find(isText) ?? '';
        }
        label = _clean(_stripMd(label).replace(/^\s*(\d+[.)]|[A-Ha-h][.)]|[-*•])\s+/, ''), MAX_LABEL);
        reply = _clean(reply, MAX_REPLY) || label;
        if (!label) continue;
        const key = label.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        options.push({ label, reply });
        if (options.length >= MAX_OPTIONS) break;
    }
    if (options.length < 2) return null;

    const am = params.allow_multiple ?? params.allowMultiple ?? params.multiple;
    return {
        question: _clean(params.question ?? params.prompt ?? '', 300),
        options,
        allowMultiple: am === true || am === 'true',
        source: 'tool',
    };
}

// A list item: "1." "1)" "A)" "a." "(B)" "- " "* " "• ", optionally with the
// marker in bold ("**A)** text", "**2.** text") or the bold opening right
// before it ("**A) The Arena** — text").
const LIST_ITEM = /^\s{0,3}(?:\*\*)?(?:(\(?\d{1,2}[.)])|(\(?[A-Ha-h][.)])|([-*•–]))(?:\*\*)?\s+(.+?)\s*$/;

// A closing line that asks for a yes/no go-ahead or general feedback, not for
// a pick from the list.
const YES_NO_TAIL = /\b(shall i|should i|want me|would you like me|ok\??$|okay|sound good|sounds good|good to go|go ahead|proceed|is that (ok|alright|fine)|any (changes|thoughts|questions)|anything else|make sense|what do you think|ready to)\b/i;

function _itemKind(m) {
    if (m[1]) return 'num';
    if (m[2]) return 'letter';
    return 'bullet';
}

/**
 * Fallback: find a trailing list of 2-8 options (numbered, lettered or
 * bulleted, markers may be bold) in a reply that asks the user to pick, and
 * turn it into options. Rules:
 *  - the list is the last block of the message: after it at most two short
 *    closing lines; blank lines and indented continuation lines between
 *    items are fine; all items use the same kind of marker;
 *  - the question is the line right before the list (ends with "?") or a
 *    closing line after it (contains "?");
 *  - yes/no go-ahead and feedback questions ("Shall I go ahead?", "Any
 *    questions?") are rejected, so plans, steps and summaries stay text.
 * @param {string} text
 * @returns {{question: string, options: Array<{label: string, reply: string}>, allowMultiple: false, source: 'list'}|null}
 */
export function extractListChoices(text) {
    if (typeof text !== 'string' || !text.includes('?')) return null;
    if (text.includes('```')) return null; // code/HTML output: never
    const lines = text.replace(/\r\n/g, '\n').split('\n');

    // Closing lines after the list (max 2 non-blank, short)
    let end = lines.length - 1;
    const tailLines = [];
    while (end >= 0) {
        const line = lines[end];
        if (!line.trim()) { end--; continue; }
        if (LIST_ITEM.test(line) || /^\s{2,}\S/.test(line)) break; // item or its continuation
        if (tailLines.length >= 2 || line.length > 200) return null;
        tailLines.unshift(line.trim());
        end--;
    }
    const tail = tailLines.join(' ');

    // The list itself, walking back
    const items = [];
    let kind = null;
    let continuation = [];
    let i = end;
    for (; i >= 0; i--) {
        const line = lines[i];
        if (!line.trim()) continue;
        const m = line.match(LIST_ITEM);
        if (m) {
            const k = _itemKind(m);
            if (kind && k !== kind) break;
            kind = k;
            items.unshift({ head: m[4], more: continuation.join(' ') });
            continuation = [];
            continue;
        }
        // Indented continuation of the item above (only between items)
        if (/^\s{2,}\S/.test(line) && i > 0) { continuation.unshift(line.trim()); continue; }
        break;
    }
    if (items.length < 2 || items.length > MAX_OPTIONS) return null;

    const intro = i >= 0 ? lines[i].trim().replace(/[*_]+$/, '') : '';
    let question = '';
    if (intro.endsWith('?')) question = intro;
    else if (tail.includes('?')) question = tail;
    if (!question) return null;
    if (YES_NO_TAIL.test(question)) return null;
    if (tail && YES_NO_TAIL.test(tail)) return null;

    const options = items.map(({ head, more }) => {
        const headText = _clean(_stripMd(head).replace(/\*\*/g, ''), MAX_REPLY);
        const full = _clean(`${headText} ${_stripMd(more).replace(/\*\*/g, '')}`, MAX_REPLY);
        // "Arena fighter — sold to the pits" → label "Arena fighter"
        const split = headText.split(/\s+[—–-]\s+|:\s+/);
        let label = split[0].length >= 3 ? split[0] : headText;
        if (label.length > 70) label = label.slice(0, 67).replace(/\s+\S*$/, '') + '…';
        return { label: _clean(label, MAX_LABEL), reply: full };
    }).filter(o => o.label);
    if (options.length < 2) return null;

    return { question: _clean(_stripMd(question), 300), options, allowMultiple: false, source: 'list' };
}

/**
 * Choices for a stored message: explicit (meta.choices) or, only when
 * allowFallback is set (the caller passes it for the last message), the
 * numbered-list fallback.
 * @param {object} message
 * @param {{allowFallback?: boolean}} [opts]
 */
export function getMessageChoices(message, { allowFallback = false } = {}) {
    if (!message || message.role === 'user' || message.role === 'system') return null;
    const explicit = message.meta?.choices;
    if (explicit?.options?.length >= 2) return explicit;
    return allowFallback ? extractListChoices(message.content) : null;
}

const MARKER_RE = /\n*\[Options shown to the user as buttons[^\]\n]*\]\s*(?:\n\s*\d{1,2}\.\s[^\n]*)*\s*$/;

/**
 * Remove a trailing "[Options shown to the user as buttons…]" block that a
 * model copied from the history into its own reply.
 */
export function stripChoicesMarker(text) {
    if (typeof text !== 'string') return text;
    return text.replace(MARKER_RE, '');
}

/**
 * The offered choices as the model emitted them: a ccs_offer_choices
 * <tool_call> block in the exact format core/tools-fallback.js parses.
 * Appended to the assistant turn in the history sent to the model, so the
 * model's own past turns show it calling the tool (models copy the patterns
 * they see in their history; a prose-only history teaches them to stop).
 */
export function choicesToToolCall(choices) {
    if (!choices?.options?.length) return '';
    const parameters = {
        question: choices.question || '',
        options: choices.options.map(o => ({ label: o.label, reply: o.reply })),
    };
    if (choices.allowMultiple) parameters.allow_multiple = true;
    return `<tool_call>\n${JSON.stringify({ name: CHOICES_TOOL, parameters })}\n</tool_call>`;
}
