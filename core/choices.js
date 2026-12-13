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

const LIST_ITEM = /^\s{0,3}(?:(\d{1,2})[.)]|([A-Ha-h])[.)])\s+(.+?)\s*$/;

// A closing line that asks for a yes/no go-ahead, not for a pick from the list
const YES_NO_TAIL = /\b(shall i|should i|want me|would you like me|ok\??$|okay|sound good|sounds good|good to go|go ahead|proceed|is that (ok|alright|fine)|any (changes|thoughts))\b/i;

/**
 * Fallback: find a trailing numbered/lettered list (2-8 items) in a reply
 * that asks a question, and turn it into options. Conservative on purpose:
 * the list must be the last block of the message (at most one short closing
 * line after it, which must not be a yes/no question), and the line directly
 * before the list must end with "?" (so plans, steps and recommendations
 * introduced with ":" are left alone).
 * @param {string} text
 * @returns {{question: string, options: Array<{label: string, reply: string}>, allowMultiple: false, source: 'list'}|null}
 */
export function extractListChoices(text) {
    if (typeof text !== 'string' || !text.includes('?')) return null;
    if (text.includes('```')) return null; // code/HTML output: never
    const lines = text.replace(/\r\n/g, '\n').split('\n');

    // Walk back over trailing blank lines and at most one short non-list line
    let end = lines.length - 1;
    while (end >= 0 && !lines[end].trim()) end--;
    let tail = '';
    if (end >= 0 && !LIST_ITEM.test(lines[end])) {
        if (lines[end].length > 160) return null;
        tail = lines[end].trim();
        end--;
        while (end >= 0 && !lines[end].trim()) end--;
    }

    const items = [];
    let i = end;
    for (; i >= 0; i--) {
        const line = lines[i];
        if (!line.trim()) { if (items.length) break; continue; }
        const m = line.match(LIST_ITEM);
        if (!m) break;
        items.unshift(m[3]);
    }
    if (items.length < 2 || items.length > MAX_OPTIONS) return null;

    // The line directly before the list must be the question
    let q = i;
    while (q >= 0 && !lines[q].trim()) q--;
    const intro = q >= 0 ? lines[q].trim().replace(/[*_]+$/, '') : '';
    if (!intro.endsWith('?')) return null;
    if (YES_NO_TAIL.test(intro)) return null;
    if (tail && YES_NO_TAIL.test(tail)) return null;

    const options = items.map(raw => {
        const full = _clean(_stripMd(raw), MAX_REPLY);
        // "Arena fighter — sold to the pits" → label "Arena fighter"
        const split = full.split(/\s+[—–-]\s+|:\s+/);
        const label = _clean(split[0].length >= 3 ? split[0] : full, MAX_LABEL);
        return { label, reply: full };
    }).filter(o => o.label);
    if (options.length < 2) return null;

    return { question: '', options, allowMultiple: false, source: 'list' };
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
 * Compact text form of the offered choices, appended to the assistant turn in
 * the history sent to the model, so it remembers what the buttons said.
 */
export function choicesToHistoryText(choices) {
    if (!choices?.options?.length) return '';
    const lines = choices.options.map((o, i) => `${i + 1}. ${o.label}`);
    return `\n\n[Options shown to the user as buttons${choices.allowMultiple ? ' (multi-select)' : ''}${choices.question ? ` — ${choices.question}` : ''}]\n${lines.join('\n')}`;
}
