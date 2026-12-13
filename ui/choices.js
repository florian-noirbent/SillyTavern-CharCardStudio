/**
 * Character Card Studio — ui/choices.js
 *
 * Renders clickable answer options under an assistant message (see
 * core/choices.js for where they come from). All option text is model
 * output, so it is only ever set via textContent / attributes — never as HTML.
 *
 * Lifetime: only the choices on the LAST message of the chat are active.
 * Older ones are dimmed and disabled; this is derived from message order, so
 * it survives a reload with no extra state. The option the user picked is
 * re-detected by comparing with the next user message.
 */

import { getMessageChoices } from '../core/choices.js';

const MULTI_PREFIX = "I'll go with these: ";

/**
 * Build the choices element for a message, or null if it has none.
 * @param {object} message
 * @param {{isLast?: boolean}} [opts] - the numbered-list fallback is only
 *   used for the last message of the chat
 * @returns {HTMLElement|null}
 */
export function buildChoicesElement(message, { isLast = false } = {}) {
    const choices = getMessageChoices(message, { allowFallback: isLast });
    if (!choices) return null;

    const wrap = document.createElement('div');
    wrap.className = 'ccs-choices';
    if (choices.allowMultiple) wrap.classList.add('ccs-choices--multi');
    if (choices.source === 'list') wrap.classList.add('ccs-choices--fallback');
    wrap.dataset.messageId = message.id || '';

    const prose = String(message.content || '').toLowerCase();
    if (choices.question && !prose.includes(choices.question.toLowerCase())) {
        const q = document.createElement('div');
        q.className = 'ccs-choices-question';
        q.textContent = choices.question;
        wrap.appendChild(q);
    }
    if (choices.allowMultiple) {
        const hint = document.createElement('div');
        hint.className = 'ccs-choices-hint';
        hint.textContent = 'Pick one or more, then Send.';
        wrap.appendChild(hint);
    }

    const list = document.createElement('div');
    list.className = 'ccs-choices-list';
    choices.options.forEach((opt, i) => {
        const row = document.createElement('div');
        row.className = 'ccs-choice';

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ccs-choice-btn';
        btn.dataset.choiceAction = 'pick';
        btn.dataset.index = String(i);
        btn.dataset.reply = opt.reply;
        btn.title = opt.reply !== opt.label ? opt.reply : 'Send this answer';
        if (choices.allowMultiple) btn.setAttribute('aria-pressed', 'false');
        const num = document.createElement('span');
        num.className = 'ccs-choice-num';
        num.textContent = String(i + 1);
        const label = document.createElement('span');
        label.className = 'ccs-choice-label';
        label.textContent = opt.label;
        btn.append(num, label);

        const edit = document.createElement('button');
        edit.type = 'button';
        edit.className = 'ccs-choice-edit';
        edit.dataset.choiceAction = 'edit';
        edit.dataset.reply = opt.reply;
        edit.title = 'Edit before sending';
        edit.setAttribute('aria-label', `Edit "${opt.label}" before sending`);
        edit.innerHTML = '<i class="fa-solid fa-pen"></i>'; // static markup only

        row.append(btn, edit);
        list.appendChild(row);
    });
    wrap.appendChild(list);

    if (choices.allowMultiple) {
        const send = document.createElement('button');
        send.type = 'button';
        send.className = 'ccs-choices-send';
        send.dataset.choiceAction = 'send-multi';
        send.disabled = true;
        send.innerHTML = '<i class="fa-solid fa-paper-plane"></i> '; // static icon
        send.appendChild(document.createTextNode('Send selected'));
        wrap.appendChild(send);
    }
    return wrap;
}

/**
 * Send, and deactivate the block only if the send was accepted (sendMessage
 * returns false while a reply is generating or the session is view-only).
 * sendMessage resolves only after the whole agent turn, so acceptance is
 * detected when the user message lands (block no longer last) or on resolve.
 */
function _sendThenDeactivate(block, picked, text, handlers) {
    let done = false;
    const finish = () => { if (!done) { done = true; _deactivate(block, picked); } };
    Promise.resolve(handlers.send(text, finish)).then(ok => { if (ok) finish(); }).catch(() => {});
}

/** Disable a choices block (optionally marking the picked replies). */
function _deactivate(block, pickedReplies = []) {
    block.classList.add('ccs-choices--inactive');
    block.querySelectorAll('button').forEach(b => { b.disabled = true; });
    if (pickedReplies.length) {
        block.querySelectorAll('.ccs-choice-btn').forEach(b => {
            if (pickedReplies.includes(b.dataset.reply)) b.classList.add('ccs-choice-btn--chosen');
        });
    }
}

/**
 * Activate only the last message's choices; dim the rest and mark what was
 * picked (when the following user message equals an option's reply).
 * @param {HTMLElement} container - #ccs_messages
 * @param {Array<object>} [messages] - session messages (for picked detection)
 */
export function refreshChoicesState(container, messages = []) {
    if (!container) return;
    const all = [...container.querySelectorAll('.ccs-message')];
    const last = all[all.length - 1];
    container.querySelectorAll('.ccs-choices').forEach(block => {
        const owner = block.closest('.ccs-message');
        if (owner && owner === last) return; // stays active
        if (block.classList.contains('ccs-choices--inactive')) return;
        const idx = messages.findIndex(m => m.id && m.id === block.dataset.messageId);
        const next = idx >= 0 ? messages.slice(idx + 1).find(m => m.role === 'user') : null;
        const picked = [];
        if (next?.content) {
            const text = next.content.trim();
            const multi = text.startsWith(MULTI_PREFIX) ? text.slice(MULTI_PREFIX.length).split('; ') : null;
            block.querySelectorAll('.ccs-choice-btn').forEach(b => {
                const r = (b.dataset.reply || '').trim();
                if (r && (text === r || multi?.includes(r))) picked.push(r);
            });
        }
        _deactivate(block, picked);
    });
}

/**
 * Handle a click inside the messages container. Returns true if handled.
 * @param {Event} e
 * @param {{ send: (text: string) => Promise<boolean>|boolean, edit: (text: string) => void }} handlers
 *   send resolves true once the message was accepted (false: busy/locked/empty)
 */
export function handleChoiceClick(e, handlers) {
    const btn = e.target.closest('[data-choice-action]');
    if (!btn) return false;
    const block = btn.closest('.ccs-choices');
    if (!block || btn.disabled || block.classList.contains('ccs-choices--inactive')) return true;

    const action = btn.dataset.choiceAction;
    const multi = block.classList.contains('ccs-choices--multi');

    if (action === 'edit') {
        handlers.edit(btn.dataset.reply || '');
        return true;
    }
    if (action === 'pick' && multi) {
        const on = !btn.classList.contains('ccs-choice-btn--selected');
        btn.classList.toggle('ccs-choice-btn--selected', on);
        btn.setAttribute('aria-pressed', on ? 'true' : 'false');
        const send = block.querySelector('.ccs-choices-send');
        if (send) send.disabled = !block.querySelector('.ccs-choice-btn--selected');
        return true;
    }
    if (action === 'pick') {
        const reply = btn.dataset.reply || '';
        _sendThenDeactivate(block, [reply], reply, handlers);
        return true;
    }
    if (action === 'send-multi') {
        const replies = [...block.querySelectorAll('.ccs-choice-btn--selected')].map(b => b.dataset.reply).filter(Boolean);
        if (!replies.length) return true;
        _sendThenDeactivate(block, replies, replies.length === 1 ? replies[0] : `${MULTI_PREFIX}${replies.join('; ')}`, handlers);
        return true;
    }
    return true;
}
