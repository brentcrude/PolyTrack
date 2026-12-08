/* Polytrack Codes: pages and behaviour.
 * All data access goes through window.polytrack (see api.js); nothing here knows about Supabase.
 *
 * Routes (hash based, so it works on any static host and links are shareable):
 *   #/                       all tracks
 *   #/new                    create a track with its first release
 *   #/t/<id>                 a track (defaults to its newest stable release)
 *   #/t/<id>/r/<releaseId>   a track, showing one specific release
 */
(function () {
  'use strict';

  const MAX = { name: 60, desc: 500, notes: 1000, ver: 24, comment: 2000, code: 200000, annTitle: 80, annBody: 1000,
    collName: 60, collDesc: 300 };
  const VER_RE = /^[A-Za-z0-9][A-Za-z0-9._+\- ]{0,23}$/;
  const $ = (id) => document.getElementById(id);

  const S = {
    api: null, auth: null, me: { id: null, isAdmin: false },
    view: null, nav: 0, firstRoute: true,
    home: { tracks: [], loaded: false, channel: 'all', version: 'all', diff: 'all', recent: 'any', q: '', sort: 'updated' },
    track: null, refresh: null, announcements: [], annRender: null,
    pending: null, pendingTimer: null, feedTimer: null, toastTimer: null
  };

  /* ---------- helpers ---------- */
  function h(tag, props) {
    const el = document.createElement(tag);
    const p = props || {};
    Object.keys(p).forEach((k) => {
      const v = p[k];
      if (v === null || v === undefined || v === false) return;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else el.setAttribute(k, v === true ? '' : v);
    });
    for (let i = 2; i < arguments.length; i++) {
      [].concat(arguments[i]).forEach((c) => {
        if (c === null || c === undefined || c === false) return;
        el.append(c.nodeType ? c : document.createTextNode(String(c)));
      });
    }
    return el;
  }

  function naturalCompare(a, b) {
    const pa = String(a).toLowerCase().split(/(\d+)/), pb = String(b).toLowerCase().split(/(\d+)/);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const x = pa[i] === undefined ? '' : pa[i], y = pb[i] === undefined ? '' : pb[i];
      if (x === y) continue;
      if (/^\d+$/.test(x) && /^\d+$/.test(y)) return parseInt(x, 10) - parseInt(y, 10);
      return x < y ? -1 : 1;
    }
    return 0;
  }

  const channelLabel = (c) => (c === 'dev' ? 'Dev release' : 'Stable');
  const plural = (n, w) => n + ' ' + w + (n === 1 ? '' : 's');
  const fmtDate = (ms) => (ms ? new Date(ms).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '');
  const relLabel = (r) => 'v' + r.gameVersion + ' ' + channelLabel(r.channel);

  // Difficulty (creator's call) and rating (everyone else's): scores 1-5, where 1-4 are checkpoints and 5 is the finish line.
  const DIFFS = [null, 'Easy', 'Medium', 'Hard', 'Expert', 'Extreme'];
  const RATE_WORDS = [null, 'Rough', 'Okay', 'Good', 'Great', 'Flawless'];
  const RECENT = { any: 0, '1': 864e5, '7': 7 * 864e5, '30': 30 * 864e5 };
  const rateName = (i) => (i === 5 ? 'Finish line' : 'Checkpoint ' + i) + ', ' + RATE_WORDS[i];

  function diffPill(d, id) {
    return d ? h('span', { class: 'pill diff d' + d, id, text: DIFFS[d] }) : h('span', { class: 'pill plain', id, text: 'Difficulty not set' });
  }

  // Four round checkpoints and a chequered finish flag. Read-only by default (value 0-5);
  // with interactive:true it is a radio group that calls onPick(score) (onPick(0) when the current score is tapped again).
  function checkpointBar(o) {
    const value = o.value || 0;
    const wrap = h('span', Object.assign({ class: 'cpbar' + (o.small ? ' small' : '') + (o.interactive ? ' live' : '') },
      o.interactive ? { role: 'radiogroup', 'aria-label': o.label || 'Your rating' } : { role: 'img', 'aria-label': o.label || '' }));
    const nodes = [];
    for (let i = 1; i <= 5; i++) {
      const cls = 'cp' + (i === 5 ? ' flag' : '') + (i <= value ? ' on' : '');
      const n = o.interactive
        ? h('button', { class: cls, type: 'button', role: 'radio', 'data-score': i, 'aria-checked': String(i === value), 'aria-label': rateName(i),
            title: rateName(i), tabindex: (value ? i === value : i === 1) ? '0' : '-1' })
        : h('span', { class: cls, 'aria-hidden': 'true' });
      nodes.push(n);
      wrap.append(n);
    }
    if (o.interactive) {
      nodes.forEach((n, idx) => {
        const i = idx + 1;
        n.addEventListener('click', () => o.onPick(i === value ? 0 : i));
        n.addEventListener('pointerenter', () => nodes.forEach((m, j) => m.classList.toggle('pv', j < i)));
        n.addEventListener('keydown', (e) => {
          const to = { ArrowRight: idx + 1, ArrowUp: idx + 1, ArrowLeft: idx - 1, ArrowDown: idx - 1, Home: 0, End: 4 }[e.key];
          if (to === undefined) return;
          e.preventDefault();
          const next = nodes[Math.max(0, Math.min(4, to))];
          nodes.forEach((m) => m.setAttribute('tabindex', m === next ? '0' : '-1'));
          next.focus();
        });
      });
      wrap.addEventListener('pointerleave', () => nodes.forEach((m) => m.classList.remove('pv')));
    }
    return wrap;
  }

  const ratingText = (avg, n) => (n ? avg.toFixed(1) + ' out of 5, ' + plural(n, 'rating') : 'No ratings yet');

  // Difficulty radio group (Easy to Extreme). initial may be null.
  function difficultyField(idp, initial) {
    const err = h('p', { class: 'err', role: 'alert' });
    const seg = h('div', { class: 'seg seg5' });
    for (let i = 1; i <= 5; i++) {
      const input = h('input', { type: 'radio', name: idp + '-diff', value: String(i), id: idp + '-diff' + i });
      if (initial === i) input.checked = true;
      seg.append(h('label', {}, input, h('span', { class: 's-d' + i, text: DIFFS[i] })));
    }
    const el = h('fieldset', { class: 'diff-field' },
      h('legend', { class: 'lab', text: 'Difficulty' }), seg,
      h('p', { class: 'hint', text: 'How hard is this track to finish? You can change it later.' }), err);
    return {
      el,
      read() { const c = seg.querySelector('input:checked'); return c ? Number(c.value) : null; },
      validate(required) {
        if (required && !this.read()) { err.textContent = 'Choose how hard the track is.'; return false; }
        err.textContent = ''; return true;
      }
    };
  }

  // All popups (toasts, dialogs, announcements) live in popups.js; this keeps the short name used throughout the page.
  function toast(msg) { if (window.Popups) window.Popups.toast(msg); }

  function setBanner(msg) {
    const b = $('banner');
    b.textContent = msg || '';
    b.hidden = !msg;
  }

  function legacyCopy(text) {
    const ta = h('textarea', { 'aria-hidden': 'true', style: 'position:fixed;top:0;left:0;opacity:0' });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    ta.remove();
    return ok;
  }

  function copyCode(text, btn) {
    const done = (ok) => {
      toast(ok ? 'Code copied' : 'Copy failed. Open the code and select it.');
      if (ok && btn) {
        const old = btn.textContent;
        btn.textContent = 'Copied';
        setTimeout(() => { btn.textContent = old; }, 1500);
      }
    };
    try {
      navigator.clipboard.writeText(text).then(() => done(true), () => done(legacyCopy(text)));
    } catch (e) {
      done(legacyCopy(text));
    }
  }

  function store(key, val) { try { localStorage.setItem(key, val); } catch (e) { /* storage may be blocked */ } }
  function recall(key) { try { return localStorage.getItem(key) || ''; } catch (e) { return ''; } }

  /* ---------- display filters: hidden drivers and tracks with no creation date ----------
   * Both are this browser's own preferences (localStorage), so they need no database change.
   * Hidden drivers are stored as ids; their names are looked up only when the list is shown. */
  function hiddenFromStorage() {
    try {
      const raw = localStorage.getItem('pt-hidden-users');
      const ids = raw ? JSON.parse(raw) : [];
      return new Set(Array.isArray(ids) ? ids.filter((x) => typeof x === 'string') : []);
    } catch (e) { return new Set(); }
  }
  S.hidden = hiddenFromStorage();
  S.hideUndated = recall('pt-hide-undated') === '1';

  const isHidden = (id) => !!(id && S.hidden.has(id));
  const datedOk = (t) => !S.hideUndated || !!(t && t.createdAt);
  function setHidden(id, hide) {
    if (!id) return;
    if (hide) S.hidden.add(id); else S.hidden.delete(id);
    try { localStorage.setItem('pt-hidden-users', JSON.stringify(Array.from(S.hidden))); } catch (e) { /* storage may be blocked */ }
  }

  // A small "Hide driver" control for cards and track pages, so the filter is one click away from the content.
  function hideDriverButton(id, label) {
    if (!id || (S.me.id && S.me.id === id) || isHidden(id)) return null;
    const b = h('button', { class: 'hide-btn', type: 'button', text: 'Hide driver' });
    b.setAttribute('aria-label', 'Hide tracks by ' + (label || 'this driver'));
    b.addEventListener('click', () => {
      setHidden(id, true);
      toast('Driver hidden. Restore them under “Hidden drivers” on the tracks page.');
      route(true);
    });
    return b;
  }

  // Fill every [data-author] under root with the author's display name.
  function fillNames(root, ids) {
    const uniq = Array.from(new Set(ids.filter(Boolean)));
    if (!uniq.length || !S.api) return;
    S.api.profiles(uniq).then((ps) => {
      root.querySelectorAll('[data-author]').forEach((n) => {
        const p = ps[n.getAttribute('data-author')];
        n.textContent = p && p.isMe ? 'you' : (p && p.name) || 'Someone';
      });
    }, () => { /* names stay as placeholders */ });
  }
  // Author names link to that person's page; fillNames() fills in the display name.
  const authorSpan = (id) => (id
    ? h('a', { class: 'who-link', href: '#/u/' + encodeURIComponent(id), 'data-author': id, text: '…' })
    : h('span', { text: 'Someone' }));

  // Two-tap delete: the first tap arms the button, the second (within 4 s) confirms.
  function deleteButton(key, label, rerender, onConfirm) {
    const armed = S.pending === key;
    const b = h('button', {
      class: 'btn small danger' + (armed ? ' confirm' : ''), type: 'button',
      text: armed ? 'Confirm delete' : 'Delete', 'aria-label': (armed ? 'Confirm delete ' : 'Delete ') + label
    });
    b.addEventListener('click', () => {
      if (S.pending !== key) {
        S.pending = key;
        rerender();
        clearTimeout(S.pendingTimer);
        S.pendingTimer = setTimeout(() => { if (S.pending === key) { S.pending = null; rerender(); } }, 4000);
        return;
      }
      S.pending = null;
      b.disabled = true;
      onConfirm();
    });
    return b;
  }

  function emptyCard(title, text, action) {
    return h('div', { class: 'empty' }, h('h3', { text: title }), h('p', { text }), action || null);
  }

  /* ---------- forms ---------- */
  function field(label, control) {
    const extra = [].slice.call(arguments, 2);
    return h('div', { class: 'field' }, h('label', { for: control.id, text: label }), control, extra);
  }

  function setErr(p, input, msg) {
    p.textContent = msg || '';
    if (input) input.setAttribute('aria-invalid', msg ? 'true' : 'false');
  }

  function channelSeg(name) {
    return h('fieldset', {},
      h('legend', { class: 'lab', text: 'Release channel' }),
      h('div', { class: 'seg' },
        h('label', {}, h('input', { type: 'radio', name, value: 'stable', checked: true }), h('span', { class: 's-stable', text: 'Stable' })),
        h('label', {}, h('input', { type: 'radio', name, value: 'dev' }), h('span', { class: 's-dev', text: 'Dev release' }))
      ),
      h('p', { class: 'hint', text: 'Choose Dev when the code was built on a pre-release game version.' })
    );
  }

  // The version / channel / code / notes fields shared by "new track" and "add a release".
  function releaseFields(idp, known) {
    const version = h('input', { type: 'text', id: idp + '-version', maxlength: MAX.ver, autocomplete: 'off', list: idp + '-versions', placeholder: 'e.g. 0.6.0 or a dev build label' });
    const datalist = h('datalist', { id: idp + '-versions' });
    const eVersion = h('p', { class: 'err', role: 'alert' });
    const code = h('textarea', { id: idp + '-code', spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off', placeholder: 'Paste the code exported from the game' });
    const eCode = h('p', { class: 'err', role: 'alert' });
    const count = h('p', { class: 'count', text: '0 characters' });
    const notes = h('textarea', { id: idp + '-notes', class: 'short', maxlength: MAX.notes, placeholder: 'What is in this release? (optional)' });
    const seg = channelSeg(idp + '-channel');
    const radios = () => seg.querySelectorAll('input[type="radio"]');

    const setKnown = (list) => { datalist.textContent = ''; list.forEach((v) => datalist.append(h('option', { value: v }))); };
    setKnown(known || []);

    const lastVersion = recall('pt-version');
    if (lastVersion) version.value = lastVersion;
    if (recall('pt-channel') === 'dev') seg.querySelector('input[value="dev"]').checked = true;

    code.addEventListener('input', () => {
      const n = code.value.trim().length;
      count.textContent = n.toLocaleString() + ' character' + (n === 1 ? '' : 's');
    });

    const el = h('div', {},
      field('Game version', version, datalist, h('p', { class: 'hint', text: 'Use the version number the game shows.' }), eVersion),
      seg,
      field('Track code', code, eCode, count),
      field('Release notes (optional)', notes)
    );

    return {
      el, setKnown,
      read() {
        return { gameVersion: version.value.trim(), channel: seg.querySelector('input:checked').value, code: code.value.trim(), notes: notes.value.trim() };
      },
      validate() {
        const v = this.read();
        let ok = true;
        if (!v.gameVersion) { setErr(eVersion, version, 'Enter the game version.'); ok = false; }
        else if (!VER_RE.test(v.gameVersion)) { setErr(eVersion, version, 'Use letters, numbers, dots, dashes or plus signs, up to ' + MAX.ver + ' characters.'); ok = false; }
        else setErr(eVersion, version, '');
        if (!v.code) { setErr(eCode, code, 'Paste the track code.'); ok = false; }
        else if (v.code.length > MAX.code) { setErr(eCode, code, 'This code is over ' + MAX.code.toLocaleString() + ' characters, which is too long to store.'); ok = false; }
        else setErr(eCode, code, '');
        return ok;
      },
      codeError(msg) { setErr(eCode, code, msg); },
      remember() { const v = this.read(); store('pt-version', v.gameVersion); store('pt-channel', v.channel); },
      reset() {
        code.value = ''; notes.value = ''; count.textContent = '0 characters';
        setErr(eVersion, version, ''); setErr(eCode, code, '');
      },
      focus() { version.focus(); },
      disable(b) { [version, code, notes].forEach((x) => { x.disabled = b; }); radios().forEach((r) => { r.disabled = b; }); }
    };
  }

  function releaseErrorMessage(e) {
    const c = e && e.code;
    if (c === 'duplicate') return 'This track already has a release with this exact code.';
    if (c === 'forbidden') return 'Only the track’s owner can publish releases. Sign in with the owner’s account.';
    if (c === 'invalid') return 'The server rejected this release. Check the version, code and notes lengths.';
    if (c === 'not_found') return 'This track no longer exists.';
    return 'Could not publish the release. Try again in a moment.';
  }

  /* ---------- announcements ---------- */
  // Shows every active announcement this browser has not seen yet (popups.js remembers what was closed).
  async function checkAnnouncements() {
    if (!S.api || !S.api.listAnnouncements || !window.Popups) return;
    let rows;
    try { rows = await S.api.listAnnouncements(); } catch (e) { return; } // table missing or offline: just no popups
    S.announcements = rows;
    if (S.annRender) S.annRender();
    const now = Date.now();
    rows.filter((a) => !a.expiresAt || a.expiresAt > now).forEach((a) => { window.Popups.announce(a); });
  }

  const ANN_STYLES = [
    ['loud', 'Obnoxious: shakes, flashes, must be clicked away'], ['party', 'Party: confetti'],
    ['warn', 'Warning'], ['success', 'Good news'], ['info', 'Plain notice']
  ];
  const ANN_EXPIRY = [['', 'Never'], ['3600000', 'In 1 hour'], ['86400000', 'In 1 day'], ['604800000', 'In 1 week']];

  // The admin-only "Announce" panel on the home page: write a popup, preview it, send it to everyone.
  function announcePanel() {
    const box = h('section', { class: 'ann-admin', id: 'ann-box', 'aria-label': 'Announcements', hidden: true });
    const btn = h('button', { class: 'btn small plain', type: 'button', id: 'ann-btn', 'aria-expanded': 'false', text: 'Announce' });
    const title = h('input', { type: 'text', id: 'a-title', maxlength: MAX.annTitle, autocomplete: 'off', placeholder: 'Headline' });
    const eTitle = h('p', { class: 'err', role: 'alert' });
    const body = h('textarea', { id: 'a-body', class: 'short', maxlength: MAX.annBody, placeholder: 'The details (optional)' });
    const style = h('select', { id: 'a-style' }, ANN_STYLES.map((o) => h('option', { value: o[0], text: o[1] })));
    const expires = h('select', { id: 'a-expires' }, ANN_EXPIRY.map((o) => h('option', { value: o[0], text: o[1] })));
    const preview = h('button', { class: 'btn plain', type: 'button', id: 'a-preview', text: 'Preview' });
    const send = h('button', { class: 'btn', type: 'submit', id: 'a-send', text: 'Send to everyone' });
    const list = h('ul', { class: 'ann-list', id: 'ann-list' });

    btn.addEventListener('click', () => {
      box.hidden = !box.hidden;
      btn.setAttribute('aria-expanded', String(!box.hidden));
      if (!box.hidden) title.focus();
    });

    const read = () => ({ title: title.value.trim(), body: body.value.trim(), style: style.value });
    const valid = () => {
      if (!title.value.trim()) { setErr(eTitle, title, 'Write a headline.'); return false; }
      setErr(eTitle, title, ''); return true;
    };
    preview.addEventListener('click', () => {
      if (!valid() || !window.Popups) return;
      const v = read();
      window.Popups.show({ title: v.title, body: v.body, style: v.style, badge: 'Preview' });
    });

    const form = h('form', { class: 'form', novalidate: true },
      h('h3', { class: 'form-title', text: 'New announcement' }),
      h('p', { class: 'hint', text: 'Everyone sees it as a popup the next time they open the site (right away if they are already here). Each person sees it once.' }),
      field('Headline', title, eTitle),
      field('Message', body),
      h('div', { class: 'ann-row' }, field('Style', style), field('Disappears', expires)),
      h('div', { class: 'submit-row' }, send, preview));
    let busy = false;
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (busy || !valid()) return;
      busy = true; send.disabled = true;
      const v = read();
      try {
        await S.api.createAnnouncement({ title: v.title.slice(0, MAX.annTitle), body: v.body.slice(0, MAX.annBody), style: v.style,
          expiresAt: expires.value ? Date.now() + Number(expires.value) : null });
        title.value = ''; body.value = '';
        toast('Announcement sent');
        await checkAnnouncements();
      } catch (err) {
        setErr(eTitle, title, err && err.code === 'forbidden'
          ? 'Only admins can announce. Add yourself to the admins table (see SETUP.md).'
          : 'Could not send. Have you run supabase/update-announcements.sql?');
      }
      busy = false; send.disabled = false;
    });

    function render() {
      list.textContent = '';
      const now = Date.now();
      S.announcements.slice().reverse().forEach((a) => {
        const live = !a.expiresAt || a.expiresAt > now;
        list.append(h('li', {},
          h('span', { class: 'pill ver', text: a.style }),
          h('span', { class: 'ann-title', text: a.title }),
          h('span', { class: 'meta', text: live ? (a.expiresAt ? 'until ' + fmtDate(a.expiresAt) : 'no end date') : 'expired ' + fmtDate(a.expiresAt) }),
          deleteButton('ann:' + a.id, 'announcement', render, async () => {
            try { await S.api.deleteAnnouncement(a.id); toast('Announcement removed'); await checkAnnouncements(); }
            catch (err) { toast('Could not remove that announcement.'); render(); }
          })));
      });
      if (!S.announcements.length) list.append(h('li', { class: 'hint', text: 'No announcements yet.' }));
    }
    box.append(form, h('h3', { class: 'section-title', text: 'Sent announcements' }), list);
    render();
    return { btn, box, render };
  }

  /* ---------- home ---------- */
  function homeVersions() {
    const seen = {};
    S.home.tracks.forEach((t) => t.gameVersions.forEach((v) => { seen[v] = true; }));
    return Object.keys(seen).sort((a, b) => naturalCompare(b, a));
  }

  // "Top rated" ranks by a smoothed average so one lone 5 does not beat a track with many good ratings; unrated tracks last.
  const smoothed = (t) => (t.ratingCount ? (t.ratingAvg * t.ratingCount + 3 * 2) / (t.ratingCount + 2) : -1);

  function visibleTracks() {
    const H = S.home, q = H.q.trim().toLowerCase();
    const out = H.tracks.filter((t) => {
      if (H.channel === 'stable' && !t.latestStable) return false;
      if (H.channel === 'dev' && !t.latestDev) return false;
      if (H.version !== 'all' && t.gameVersions.indexOf(H.version) === -1) return false;
      if (H.diff !== 'all' && String(t.difficulty) !== H.diff) return false;
      if (isHidden(t.authorId) || !datedOk(t)) return false;
      if (RECENT[H.recent] && t.updatedAt < Date.now() - RECENT[H.recent]) return false;
      if (q && (t.name + ' ' + t.description).toLowerCase().indexOf(q) === -1) return false;
      return true;
    });
    out.sort((a, b) => {
      if (H.sort === 'created') return b.createdAt - a.createdAt;
      if (H.sort === 'name') return a.name.localeCompare(b.name);
      if (H.sort === 'releases') return b.releaseCount - a.releaseCount || b.updatedAt - a.updatedAt;
      if (H.sort === 'rating') return smoothed(b) - smoothed(a) || b.ratingCount - a.ratingCount || b.updatedAt - a.updatedAt;
      if (H.sort === 'hardest') return (b.difficulty || 0) - (a.difficulty || 0) || b.updatedAt - a.updatedAt;
      return b.updatedAt - a.updatedAt;
    });
    return out;
  }

  function trackCard(t) {
    const tags = h('div', { class: 'tags' });
    if (t.difficulty) tags.append(diffPill(t.difficulty));
    if (t.latestStable) tags.append(h('span', { class: 'pill stable', text: 'Stable v' + t.latestStable }));
    if (t.latestDev) tags.append(h('span', { class: 'pill dev', text: 'Dev v' + t.latestDev }));
    if (!t.latestStable && !t.latestDev) tags.append(h('span', { class: 'pill plain', text: 'No releases yet' }));
    const by = h('div', { class: 'meta' }, 'by ', authorSpan(t.authorId));
    const hideBtn = hideDriverButton(t.authorId);
    if (hideBtn) by.append(' · ', hideBtn);
    by.append(' · ' + plural(t.releaseCount, 'release') + ' · ' + plural(t.commentCount, 'comment') + ' · updated ' + fmtDate(t.updatedAt));
    return h('li', { class: 'tcard' },
      h('h3', {}, h('a', { href: '#/t/' + encodeURIComponent(t.id), text: t.name })),
      t.description ? h('p', { class: 'desc', text: t.description }) : h('p', { class: 'desc none', text: 'No description.' }),
      tags,
      h('div', { class: 'card-rate' },
        checkpointBar({ small: true, value: Math.round(t.ratingAvg || 0), label: ratingText(t.ratingAvg || 0, t.ratingCount) }),
        h('span', { class: 'meta', text: t.ratingCount ? t.ratingAvg.toFixed(1) + ' (' + t.ratingCount + ')' : 'No ratings yet' })),
      by
    );
  }

  // The hidden-driver filter's undo list: who is hidden, and a way to show each one (or all) again.
  function hiddenDriversPanel() {
    const ids = Array.from(S.hidden);
    const btn = h('button', { class: 'chip hide-toggle', type: 'button', 'aria-expanded': 'false',
      text: 'Hidden drivers (' + ids.length + ')' });
    const box = h('div', { class: 'hide-panel', hidden: true, 'aria-label': 'Hidden drivers' });
    btn.addEventListener('click', () => { box.hidden = !box.hidden; btn.setAttribute('aria-expanded', String(!box.hidden)); });
    if (!ids.length) {
      box.append(h('p', { class: 'hint', text: 'No drivers hidden. Use “Hide driver” on a track card to filter someone out.' }));
    } else {
      const list = h('ul', { class: 'hide-list' });
      ids.forEach((id) => {
        const name = h('span', { 'data-author': id, text: '…' });
        const back = h('button', { class: 'btn small plain', type: 'button', text: 'Show again', 'aria-label': 'Show tracks from this driver again' });
        back.addEventListener('click', () => { setHidden(id, false); route(true); });
        list.append(h('li', {}, name, back));
      });
      const all = h('button', { class: 'btn small plain', type: 'button', text: 'Show every driver again' });
      all.addEventListener('click', () => {
        S.hidden.clear();
        try { localStorage.removeItem('pt-hidden-users'); } catch (e) { /* storage may be blocked */ }
        route(true);
      });
      box.append(list, all);
      fillNames(box, ids);
    }
    return { btn, box };
  }

  function showHome() {
    const H = S.home, v = S.view;
    const title = h('h2', { class: 'page-title', text: 'Tracks' });
    const ann = S.me.isAdmin ? announcePanel() : null;
    S.annRender = ann ? ann.render : null;
    const stats = h('p', { class: 'stats', id: 'h-stats' });
    const list = h('ul', { class: 'tracks', id: 'tracks' });
    const hide = hiddenDriversPanel();
    const labels = { all: 'All', stable: 'Stable', dev: 'Dev' };
    const chips = ['all', 'stable', 'dev'].map((c) => {
      const b = h('button', { class: 'chip', type: 'button', 'data-home-chan': c, 'aria-pressed': String(H.channel === c), text: labels[c] });
      b.addEventListener('click', () => { H.channel = c; syncChips(); renderTracks(); });
      return b;
    });
    const syncChips = () => chips.forEach((b) => b.setAttribute('aria-pressed', String(b.getAttribute('data-home-chan') === H.channel)));

    const q = h('input', { type: 'search', id: 'h-q', placeholder: 'Search track names and descriptions', 'aria-label': 'Search tracks' });
    q.value = H.q;
    q.addEventListener('input', () => { H.q = q.value; renderTracks(); });
    const vsel = h('select', { id: 'h-version', 'aria-label': 'Filter by game version' });
    vsel.addEventListener('change', () => { H.version = vsel.value; renderTracks(); });
    const dsel = h('select', { id: 'h-diff', 'aria-label': 'Filter by difficulty' }, h('option', { value: 'all', text: 'All difficulties' }),
      [1, 2, 3, 4, 5].map((i) => h('option', { value: String(i), text: DIFFS[i] })));
    dsel.value = H.diff;
    dsel.addEventListener('change', () => { H.diff = dsel.value; renderTracks(); });
    const rsel = h('select', { id: 'h-recent', 'aria-label': 'Filter by last update' },
      h('option', { value: 'any', text: 'Any time' }), h('option', { value: '1', text: 'Updated today' }),
      h('option', { value: '7', text: 'Updated this week' }), h('option', { value: '30', text: 'Updated this month' }));
    rsel.value = H.recent;
    rsel.addEventListener('change', () => { H.recent = rsel.value; renderTracks(); });
    // Tracks imported without a creation time show as undated; this hides them everywhere.
    const undated = h('input', { type: 'checkbox', id: 'h-undated' });
    undated.checked = S.hideUndated;
    undated.addEventListener('change', () => {
      S.hideUndated = undated.checked;
      store('pt-hide-undated', S.hideUndated ? '1' : '');
      renderTracks();
    });
    const undatedLabel = h('label', { class: 'check inline', for: 'h-undated', title: 'Tracks whose creation time is missing from the database' },
      undated, h('span', { text: 'Hide tracks with no creation date' }));
    const sort = h('select', { id: 'h-sort', 'aria-label': 'Sort order' },
      h('option', { value: 'updated', text: 'Recently updated' }),
      h('option', { value: 'created', text: 'Newest tracks' }),
      h('option', { value: 'name', text: 'Name A to Z' }),
      h('option', { value: 'releases', text: 'Most releases' }),
      h('option', { value: 'rating', text: 'Top rated' }),
      h('option', { value: 'hardest', text: 'Hardest first' }));
    sort.value = H.sort;
    sort.addEventListener('change', () => { H.sort = sort.value; renderTracks(); });

    function renderVersionSelect() {
      const vs = homeVersions();
      if (H.version !== 'all' && vs.indexOf(H.version) === -1) H.version = 'all';
      vsel.textContent = '';
      vsel.append(h('option', { value: 'all', text: 'All game versions' }));
      vs.forEach((x) => vsel.append(h('option', { value: x, text: 'v' + x })));
      vsel.value = H.version;
    }

    function clearFilters() {
      H.channel = 'all'; H.version = 'all'; H.diff = 'all'; H.recent = 'any'; H.q = ''; H.sort = 'updated';
      S.hideUndated = false; store('pt-hide-undated', ''); undated.checked = false;
      q.value = ''; sort.value = 'updated'; dsel.value = 'all'; rsel.value = 'any';
      syncChips(); renderVersionSelect(); renderTracks();
    }

    function renderTracks() {
      list.textContent = '';
      const t = H.tracks;
      const hiddenN = t.filter((x) => isHidden(x.authorId)).length;
      stats.textContent = H.loaded
        ? plural(t.length, 'track') + ' · ' + plural(t.reduce((n, x) => n + x.releaseCount, 0), 'release') + ' · ' +
          t.filter((x) => x.latestStable).length + ' with a stable release · ' + t.filter((x) => x.latestDev).length + ' with a dev release' +
          (hiddenN ? ' · ' + hiddenN + ' hidden' : '')
        : '';
      if (!H.loaded) { list.append(h('li', { class: 'empty' }, h('h3', { text: 'Loading tracks' }), h('p', { text: 'Fetching the latest list.' }))); return; }
      if (!t.length) {
        list.append(h('li', {}, emptyCard('No tracks yet', 'Create a track, publish a release for the game version it was built on, and it appears here for everyone.',
          h('a', { class: 'btn ghost small', href: '#/new', text: 'Create the first track' }))));
        return;
      }
      const rows = visibleTracks();
      if (!rows.length) {
        const b = h('button', { class: 'btn ghost small', type: 'button', text: 'Clear filters' });
        b.addEventListener('click', clearFilters);
        list.append(h('li', {}, emptyCard('Nothing matches', 'No track fits these filters.', b)));
        return;
      }
      rows.forEach((x) => list.append(trackCard(x)));
      fillNames(list, rows.map((x) => x.authorId));
    }

    v.append(
      h('div', { class: 'head-row' }, title, h('div', { class: 'actions' }, ann ? ann.btn : null,
        h('a', { class: 'btn small plain', href: '#/collections', text: 'Collections' }),
        h('a', { class: 'btn small', href: '#/new', text: 'New track' }))),
      ...(ann ? [ann.box] : []),
      stats,
      h('div', { class: 'tools' }, h('div', { class: 'chan', role: 'group', 'aria-label': 'Release channel filter' }, chips), q, vsel, dsel, rsel, sort,
        h('div', { class: 'hide-row' }, hide.btn, undatedLabel)),
      hide.box,
      list
    );
    renderVersionSelect();

    async function load() {
      const token = S.nav;
      try {
        const rows = await S.api.listTracks();
        if (token !== S.nav) return;
        H.tracks = rows; H.loaded = true; setBanner('');
      } catch (e) {
        if (token !== S.nav) return;
        H.loaded = true;
        setBanner('Could not load the tracks. Reload to try again.');
      }
      renderVersionSelect();
      renderTracks();
    }
    S.refresh = load;
    renderTracks();
    load();
    focusHeading(title);
  }

  /* ---------- new track ---------- */
  function showNew() {
    const v = S.view;
    const title = h('h2', { class: 'page-title', text: 'New track' });
    v.append(h('a', { class: 'crumb', href: '#/', text: '← All tracks' }), h('div', { class: 'head-row' }, title));
    focusHeading(title);
    if (!S.me.id) {
      v.append(emptyCard('Sign in to create a track', 'Create an account or sign in with the box at the top of the page. Browsing and copying never need one.'));
      return;
    }

    const name = h('input', { type: 'text', id: 'n-name', maxlength: MAX.name, autocomplete: 'off', placeholder: 'Name your track' });
    const eName = h('p', { class: 'err', role: 'alert' });
    const desc = h('textarea', { id: 'n-desc', class: 'short', maxlength: MAX.desc, placeholder: 'What is this track like? Length, theme, tips (optional)' });
    const diff = difficultyField('n', null);
    const rel = releaseFields('n', []);
    const submit = h('button', { class: 'btn', type: 'submit', id: 'n-submit', text: 'Create track' });
    const form = h('form', { class: 'form', novalidate: true },
      field('Track name', name, eName),
      field('Description', desc),
      diff.el,
      h('h3', { class: 'form-title', text: 'First release' }),
      rel.el,
      h('div', { class: 'submit-row' }, submit)
    );
    v.append(form);

    let busy = false;
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (busy) return;
      const nm = name.value.trim();
      let ok = true;
      if (!nm) { setErr(eName, name, 'Give the track a name.'); ok = false; } else setErr(eName, name, '');
      if (!diff.validate(true)) ok = false;
      if (!rel.validate()) ok = false;
      if (!ok) return;
      busy = true; submit.disabled = true; submit.textContent = 'Creating…';
      let created = null;
      try {
        created = await S.api.createTrack({ name: nm.slice(0, MAX.name), description: desc.value.trim().slice(0, MAX.desc), difficulty: diff.read() });
        await S.api.addRelease(created.id, rel.read());
        rel.remember();
        toast('Track created');
        location.hash = '#/t/' + encodeURIComponent(created.id);
      } catch (err) {
        if (created) {
          toast('Track created, but the first release failed. Add it from the track page.');
          location.hash = '#/t/' + encodeURIComponent(created.id);
        } else if (err && err.code === 'forbidden') {
          setErr(eName, name, 'You need to be signed in to create a track.');
        } else {
          setErr(eName, name, 'Could not create the track. Try again in a moment.');
        }
      }
      busy = false; submit.disabled = false; submit.textContent = 'Create track';
    });
  }

  /* ---------- track page ---------- */
  function showMissing(title, text) {
    S.view.textContent = '';
    const hd = h('h2', { class: 'page-title', text: title });
    S.view.append(h('a', { class: 'crumb', href: '#/', text: '← All tracks' }), h('div', { class: 'head-row' }, hd), emptyCard(title, text));
    focusHeading(hd);
  }

  async function showTrack(rt, token) {
    const v = S.view;
    v.append(h('p', { class: 'loading', text: 'Loading track…' }));
    let track;
    try {
      track = await S.api.getTrack(rt.id);
    } catch (e) {
      if (token !== S.nav) return;
      v.textContent = '';
      setBanner('Could not load this track. Reload to try again.');
      return;
    }
    if (token !== S.nav) return;
    v.textContent = '';
    if (!track) { showMissing('Track not found', 'It may have been deleted, or the link is wrong.'); return; }
    buildTrack(track, rt, token);
  }

  function buildTrack(track, rt, token) {
    const root = h('div', { class: 'track-page' });
    const T = S.track = {
      id: track.id, root, track, releases: [], comments: [], ratings: [], loaded: false,
      selectedId: null, wanted: rt.rid, wantedMissing: false, chan: 'all',
      code: {}, loadingCode: null, expanded: false
    };
    const isOwner = () => !!S.me.id && T.track.authorId === S.me.id;
    const canManage = () => isOwner() || S.me.isAdmin;
    const alive = () => token === S.nav && S.track === T;
    const relById = (id) => T.releases.find((r) => r.id === id) || null;

    const head = h('section', { class: 'thead', 'aria-label': 'Track' });
    const editBox = h('div', { class: 'panel-box', hidden: true });
    const addBox = h('div', { class: 'panel-box', hidden: true });
    const ratingBox = h('section', { class: 'rate', id: 'rating-box', 'aria-label': 'Rating' });
    const relBar = h('div', { class: 'rel-bar' });
    const panel = h('div', { class: 'rel-panel', id: 'rel-panel' });
    const history = h('ul', { class: 'history', id: 'history' });
    const historyTitle = h('h3', { class: 'section-title' });
    const commentsTitle = h('h3', { class: 'section-title' });
    const commentList = h('ul', { class: 'comments', id: 'comments' });
    const commentBox = h('div', {});

    root.append(h('a', { class: 'crumb', href: '#/', text: '← All tracks' }));
    if (isHidden(track.authorId)) {
      const show = h('button', { class: 'btn small', type: 'button', text: 'Show this driver again' });
      show.addEventListener('click', () => { setHidden(track.authorId, false); route(true); });
      root.append(h('p', { class: 'notice', role: 'status' }, 'You hid this driver, so their tracks are filtered out of lists. ', show));
    }
    root.append(
      head, editBox, addBox, ratingBox,
      h('h3', { class: 'section-title', text: 'Release' }), relBar, panel,
      historyTitle, history,
      commentsTitle, commentList, commentBox
    );
    S.view.append(root);

    /* -- selection -- */
    const defaultFor = (chan) => {
      const list = T.releases.filter((r) => chan === 'all' || r.channel === chan);
      return (list.find((r) => r.channel === 'stable') || list[0] || {}).id || null;
    };
    function chooseSelection() {
      if (T.selectedId && relById(T.selectedId)) return;
      T.wantedMissing = false;
      if (T.wanted) {
        const w = relById(T.wanted);
        if (w) {
          if (T.chan !== 'all' && w.channel !== T.chan) T.chan = 'all'; // a linked release is never hidden by the filter
          T.selectedId = w.id;
          return;
        }
        T.wantedMissing = true;
      }
      T.selectedId = defaultFor(T.chan);
    }
    function select(id, replaceUrl) {
      T.selectedId = id; T.wanted = id; T.wantedMissing = false; T.expanded = false;
      if (replaceUrl && id) { try { window.history.replaceState(null, '', '#/t/' + encodeURIComponent(T.id) + '/r/' + encodeURIComponent(id)); } catch (e) { /* ignore */ } }
      renderBar(); renderPanel(); renderHistory(); syncCommentSelect(true);
    }
    T.onRoute = (rid) => {
      if (rid && relById(rid)) { select(rid, false); return; }
      T.wanted = rid;
      T.selectedId = null; chooseSelection();
      renderBar(); renderPanel(); renderHistory(); syncCommentSelect(true);
    };

    /* -- header -- */
    function renderHead() {
      head.textContent = '';
      const t = T.track;
      document.title = t.name + ' · Polytrack Codes';
      const title = h('h2', { class: 'page-title', id: 't-name', text: t.name });
      head.append(title);
      head.append(t.description ? h('p', { class: 'desc', id: 't-desc', text: t.description }) : h('p', { class: 'desc none', id: 't-desc', text: 'No description.' }));
      head.append(h('div', { class: 'tags' }, diffPill(t.difficulty, 't-diff')));
      head.append(h('div', { class: 'meta' }, 'by ', authorSpan(t.authorId), ' · created ' + (fmtDate(t.createdAt) || 'unknown') + ' · updated ' + fmtDate(t.updatedAt)));
      const actions = h('div', { class: 'actions' });
      if (isOwner()) {
        const edit = h('button', { class: 'btn small plain', type: 'button', id: 'edit-btn', text: 'Edit track', 'aria-expanded': String(!editBox.hidden) });
        edit.addEventListener('click', () => { editBox.hidden ? openEdit() : (editBox.hidden = true, renderHead()); });
        const add = h('button', { class: 'btn small', type: 'button', id: 'add-btn', text: 'Add a release', 'aria-expanded': String(!addBox.hidden) });
        add.addEventListener('click', () => { addBox.hidden = !addBox.hidden; renderHead(); if (!addBox.hidden && T.addForm) T.addForm.focus(); });
        actions.append(add, edit);
      }
      if (canManage()) {
        actions.append(deleteButton('track:' + T.id, 'track', renderHead, async () => {
          try { await S.api.deleteTrack(T.id); toast('Track deleted'); location.hash = '#/'; }
          catch (e) { toast('Could not delete that track.'); renderHead(); }
        }));
      }
      const hideB = hideDriverButton(t.authorId);
      if (hideB) actions.append(hideB);
      if (actions.children.length) head.append(actions);
      fillNames(head, [t.authorId]);
    }

    function openEdit() {
      editBox.hidden = false;
      editBox.textContent = '';
      const name = h('input', { type: 'text', id: 'e-name', maxlength: MAX.name, autocomplete: 'off' });
      name.value = T.track.name;
      const eName = h('p', { class: 'err', role: 'alert' });
      const desc = h('textarea', { id: 'e-desc', class: 'short', maxlength: MAX.desc });
      desc.value = T.track.description;
      const diff = difficultyField('e', T.track.difficulty);
      const save = h('button', { class: 'btn', type: 'submit', text: 'Save changes' });
      const cancel = h('button', { class: 'btn plain', type: 'button', text: 'Cancel' });
      cancel.addEventListener('click', () => { editBox.hidden = true; renderHead(); });
      const form = h('form', { class: 'form', novalidate: true },
        h('h3', { class: 'form-title', text: 'Edit track' }),
        field('Track name', name, eName), field('Description', desc), diff.el,
        h('div', { class: 'submit-row' }, save, cancel));
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const nm = name.value.trim();
        if (!nm) { setErr(eName, name, 'Give the track a name.'); return; }
        setErr(eName, name, '');
        save.disabled = true;
        try {
          await S.api.updateTrack(T.id, { name: nm.slice(0, MAX.name), description: desc.value.trim().slice(0, MAX.desc), difficulty: diff.read() });
          editBox.hidden = true; toast('Track updated');
          await load();
        } catch (err) {
          setErr(eName, name, err && err.code === 'forbidden' ? 'Only the track’s owner can edit it.' : 'Could not save. Try again in a moment.');
        }
        save.disabled = false;
      });
      editBox.append(form);
      renderHead();
      name.focus();
    }

    /* -- release picker -- */
    function releaseOption(r) {
      let label = 'v' + r.gameVersion + ' · ' + channelLabel(r.channel) + ' · ' + fmtDate(r.createdAt);
      const newest = (ch) => (T.releases.find((x) => x.channel === ch) || {}).id;
      if (r.id === newest('stable')) label += ' · latest stable';
      else if (r.id === newest('dev')) label += ' · latest dev';
      return label;
    }

    function renderBar() {
      relBar.textContent = '';
      const labels = { all: 'All', stable: 'Stable', dev: 'Dev' };
      const chips = h('div', { class: 'chan', role: 'group', 'aria-label': 'Release channel filter' });
      ['all', 'stable', 'dev'].forEach((c) => {
        const b = h('button', { class: 'chip', type: 'button', 'data-rel-chan': c, 'aria-pressed': String(T.chan === c), text: labels[c] });
        b.addEventListener('click', () => {
          T.chan = c;
          const sel = relById(T.selectedId);
          if (!sel || (c !== 'all' && sel.channel !== c)) {
            const id = defaultFor(c);
            if (id) { select(id, true); return; }
            // Nothing in this channel: show the empty state rather than a release the filter hides.
            T.selectedId = null; T.wanted = null; T.expanded = false;
            renderBar(); renderPanel(); renderHistory(); syncCommentSelect(true);
            return;
          }
          renderBar();
        });
        chips.append(b);
      });
      const list = T.releases.filter((r) => T.chan === 'all' || r.channel === T.chan);
      const sel = h('select', { id: 'rel-select', 'aria-label': 'Choose a release' });
      if (!list.length) { sel.append(h('option', { value: '', text: T.releases.length ? 'No releases in this channel' : 'No releases yet' })); sel.disabled = true; }
      else list.forEach((r) => sel.append(h('option', { value: r.id, text: releaseOption(r) })));
      if (list.length && list.some((r) => r.id === T.selectedId)) sel.value = T.selectedId;
      sel.addEventListener('change', () => { if (sel.value) select(sel.value, true); });
      relBar.append(chips, sel);
    }

    /* -- selected release -- */
    function ensureCode(r) {
      if (T.code[r.id] !== undefined || T.loadingCode === r.id) return;
      T.loadingCode = r.id;
      S.api.getRelease(r.id).then((full) => { T.code[r.id] = full && typeof full.code === 'string' ? full.code : null; }, () => { T.code[r.id] = null; })
        .then(() => { if (T.loadingCode === r.id) T.loadingCode = null; if (alive() && T.selectedId === r.id) renderPanel(); });
    }

    function renderPanel() {
      panel.textContent = '';
      panel.className = 'rel-panel';
      const r = relById(T.selectedId);
      if (!r) {
        panel.append(h('p', { class: 'hint', text: T.releases.length
          ? 'No release matches this channel.'
          : (isOwner() ? 'No releases yet. Use “Add a release” to publish the first one.' : 'This track has no releases yet.') }));
        return;
      }
      panel.classList.add(r.channel);
      panel.append(h('div', { class: 'rel-top' },
        h('div', { class: 'tags' },
          h('span', { class: 'pill ' + r.channel, text: channelLabel(r.channel) }),
          h('span', { class: 'pill ver', text: 'v' + r.gameVersion })),
        h('span', { class: 'meta', text: 'published ' + fmtDate(r.createdAt) + ' · ' + r.codeLength.toLocaleString() + ' chars' })));
      if (T.wantedMissing) panel.append(h('p', { class: 'notice', role: 'status', text: 'That release no longer exists. Showing the latest instead.' }));
      if (r.channel === 'dev') {
        panel.append(h('p', { class: 'notice dev', id: 'dev-notice', role: 'note',
          text: 'Dev release. This code was built on a pre-release game version (v' + r.gameVersion + ') and may not load on the stable game.' }));
      }
      if (r.notes) panel.append(h('p', { class: 'notes', text: r.notes }));

      const code = T.code[r.id];
      const actions = h('div', { class: 'actions' });
      if (code === undefined) {
        panel.append(h('p', { class: 'code', id: 'code-block', text: 'Loading code…' }));
        ensureCode(r);
        actions.append(h('button', { class: 'btn small', type: 'button', disabled: true, text: 'Copy code' }));
      } else if (code === null) {
        panel.append(h('p', { class: 'notice', role: 'alert', text: 'Could not load this code.' }));
        const retry = h('button', { class: 'btn small', type: 'button', text: 'Retry' });
        retry.addEventListener('click', () => { T.code[r.id] = undefined; renderPanel(); });
        actions.append(retry);
      } else {
        panel.append(h('p', { class: 'code' + (T.expanded ? ' full' : ''), id: 'code-block', text: code }));
        const copy = h('button', { class: 'btn small', type: 'button', id: 'copy-btn', text: 'Copy code' });
        copy.addEventListener('click', () => copyCode(code, copy));
        const toggle = h('button', { class: 'btn small plain', type: 'button', 'aria-expanded': String(T.expanded), 'aria-controls': 'code-block', text: T.expanded ? 'Collapse' : 'Show full code' });
        toggle.addEventListener('click', () => { T.expanded = !T.expanded; renderPanel(); });
        actions.append(copy, toggle);
      }
      if (canManage()) {
        actions.append(deleteButton('rel:' + r.id, 'release v' + r.gameVersion, renderPanel, async () => {
          try { await S.api.deleteRelease(r.id); toast('Release deleted'); T.selectedId = null; T.wanted = null; await load(); }
          catch (e) { toast('Could not delete that release.'); renderPanel(); }
        }));
      }
      panel.append(actions);
    }

    function renderHistory() {
      historyTitle.textContent = 'All releases (' + T.releases.length + ')';
      history.textContent = '';
      if (!T.releases.length) { history.hidden = true; return; }
      history.hidden = false;
      T.releases.forEach((r) => {
        const a = h('a', { href: '#/t/' + encodeURIComponent(T.id) + '/r/' + encodeURIComponent(r.id), 'aria-current': String(r.id === T.selectedId) },
          h('span', { class: 'pill ' + r.channel, text: channelLabel(r.channel) }),
          h('span', { class: 'pill ver', text: 'v' + r.gameVersion }),
          h('span', { class: 'snip', text: r.notes || 'No release notes' }),
          h('span', { class: 'meta', text: fmtDate(r.createdAt) }));
        history.append(h('li', {}, a));
      });
    }

    /* -- add a release -- */
    function knownVersions() {
      const seen = {};
      T.releases.forEach((r) => { seen[r.gameVersion] = true; });
      return Object.keys(seen).sort((a, b) => naturalCompare(b, a));
    }
    function ensureAddForm() {
      if (!isOwner()) return;
      if (T.addForm) { T.addForm.setKnown(knownVersions()); return; }
      const rel = T.addForm = releaseFields('add', knownVersions());
      const submit = h('button', { class: 'btn', type: 'submit', id: 'add-submit', text: 'Publish release' });
      const form = h('form', { class: 'form', novalidate: true },
        h('h3', { class: 'form-title', text: 'Add a release' }),
        h('p', { class: 'hint', text: 'A release is this track on one game version. Add a new one when the game updates or you fix the track.' }),
        rel.el, h('div', { class: 'submit-row' }, submit));
      let busy = false;
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (busy || !rel.validate()) return;
        busy = true; submit.disabled = true; submit.textContent = 'Publishing…';
        try {
          const made = await S.api.addRelease(T.id, rel.read());
          rel.remember(); rel.reset();
          addBox.hidden = true;
          toast('Release published');
          T.wanted = made && made.id; T.selectedId = null; T.expanded = false;
          await load();
          if (T.selectedId) { try { window.history.replaceState(null, '', '#/t/' + encodeURIComponent(T.id) + '/r/' + encodeURIComponent(T.selectedId)); } catch (err) { /* ignore */ } }
        } catch (err) {
          rel.codeError(releaseErrorMessage(err));
        }
        busy = false; submit.disabled = false; submit.textContent = 'Publish release';
      });
      addBox.append(form);
    }

    /* -- rating -- */
    let rateBusy = false;
    function renderRating() {
      ratingBox.textContent = '';
      const rs = T.ratings, n = rs.length;
      const avg = n ? rs.reduce((a, g) => a + g.score, 0) / n : 0;
      const mine = S.me.id ? rs.find((g) => g.userId === S.me.id) || null : null;
      ratingBox.append(h('h3', { class: 'section-title', text: 'Rating' }));
      ratingBox.append(h('div', { class: 'rate-top' },
        h('span', { class: 'rate-avg' + (n ? '' : ' none'), id: 'rating-avg', text: n ? avg.toFixed(1) : 'No ratings yet' }),
        checkpointBar({ value: Math.round(avg), label: ratingText(avg, n) }),
        n ? h('span', { class: 'meta', id: 'rating-count', text: 'out of 5 · ' + plural(n, 'rating') }) : null));
      if (n) {
        const dist = h('ul', { class: 'dist', 'aria-label': 'Ratings by score' });
        for (let sc = 5; sc >= 1; sc--) {
          const c = rs.filter((g) => g.score === sc).length;
          const fill = h('span', { class: 'fill' });
          fill.style.width = Math.round((c / n) * 100) + '%';
          dist.append(h('li', { 'data-score': sc }, h('span', { text: (sc === 5 ? 'Finish ' : 'CP ' + sc + ' ') + RATE_WORDS[sc] }), h('span', { class: 'track' }, fill), h('span', { text: String(c) })));
        }
        ratingBox.append(dist);
      }
      const box = h('div', { class: 'rate-mine' });
      if (!S.me.id) box.append(h('p', { class: 'hint', id: 'rating-hint', text: 'Sign in with the box at the top of the page to rate this track.' }));
      else if (isOwner()) box.append(h('p', { class: 'hint', id: 'rating-hint', text: 'You can’t rate your own track.' }));
      else {
        const note = h('p', { class: 'hint', id: 'rating-note', text: mine
          ? 'You rated it ' + rateName(mine.score) + '. Pick another, or tap your score again to remove it.'
          : 'Pick a checkpoint, or the finish line for a flawless track.' });
        box.append(h('span', { class: 'lab', text: 'Your rating' }), checkpointBar({
          interactive: true, value: mine ? mine.score : 0, label: 'Your rating',
          onPick: async (score) => {
            if (rateBusy) return;
            rateBusy = true;
            const hadFocus = ratingBox.contains(document.activeElement);
            try {
              if (score) await S.api.rateTrack(T.id, score); else await S.api.clearRating(T.id);
              toast(score ? 'Rating saved' : 'Rating removed');
              await load();
            } catch (err) {
              toast(err && err.code === 'forbidden' ? 'You can’t rate this track.' : 'Could not save your rating.');
            }
            rateBusy = false;
            if (hadFocus) { const f = ratingBox.querySelector('.rate-mine [tabindex="0"]'); if (f) f.focus(); }
          }
        }), note);
      }
      ratingBox.append(box);
    }

    /* -- comments -- */
    function renderComments() {
      commentsTitle.textContent = 'Comments (' + T.comments.length + ')';
      commentList.textContent = '';
      if (!T.comments.length) { commentList.append(h('li', { class: 'hint', text: 'No comments yet.' })); return; }
      T.comments.forEach((c) => {
        const rel = c.releaseId ? relById(c.releaseId) : null;
        const mine = !!S.me.id && c.authorId === S.me.id;
        const head2 = h('div', { class: 'comment-head' },
          h('div', { class: 'tags' }, h('span', { class: 'who' }, authorSpan(c.authorId)),
            rel ? h('span', { class: 'pill ' + rel.channel, text: 'on ' + relLabel(rel) }) : null),
          h('span', { class: 'meta', text: fmtDate(c.createdAt) }));
        const li = h('li', { class: 'comment' }, head2, h('p', { class: 'comment-body', text: c.body }));
        if (mine || S.me.isAdmin) {
          li.append(h('div', { class: 'actions' }, deleteButton('c:' + c.id, 'comment', renderComments, async () => {
            try { await S.api.deleteComment(c.id); toast('Comment deleted'); await load(); }
            catch (e) { toast('Could not delete that comment.'); renderComments(); }
          })));
        }
        commentList.append(li);
      });
      fillNames(commentList, T.comments.map((c) => c.authorId));
    }

    let cSelect = null, cBody = null, cTouched = false;
    function syncCommentSelect(force) {
      if (!cSelect) return;
      const prev = cSelect.value;
      cSelect.textContent = '';
      cSelect.append(h('option', { value: '', text: 'General (whole track)' }));
      T.releases.forEach((r) => cSelect.append(h('option', { value: r.id, text: relLabel(r) })));
      const want = force || !cTouched ? (T.selectedId || '') : prev;
      cSelect.value = T.releases.some((r) => r.id === want) ? want : '';
      if (force) cTouched = false;
    }

    function buildCommentForm() {
      commentBox.textContent = '';
      if (!S.me.id) {
        commentBox.append(h('p', { class: 'hint', id: 'c-signin', text: 'Sign in with the box at the top of the page to leave a comment.' }));
        return;
      }
      cBody = h('textarea', { id: 'c-body', maxlength: MAX.comment, placeholder: 'Leave a comment, bug report or tip' });
      cSelect = h('select', { id: 'c-release', 'aria-label': 'Which release is this about?' });
      cSelect.addEventListener('change', () => { cTouched = true; });
      const eC = h('p', { class: 'err', role: 'alert' });
      const send = h('button', { class: 'btn', type: 'submit', id: 'c-submit', text: 'Comment' });
      const form = h('form', { class: 'form comment-form', novalidate: true },
        field('Comment', cBody, eC),
        h('div', { class: 'comment-row' },
          h('div', { class: 'grow' }, h('label', { class: 'lab', for: 'c-release', text: 'About' }), cSelect), send));
      let busy = false;
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (busy) return;
        const body = cBody.value.trim();
        if (!body) { setErr(eC, cBody, 'Write something first.'); return; }
        setErr(eC, cBody, '');
        busy = true; send.disabled = true;
        try {
          await S.api.addComment(T.id, { releaseId: cSelect.value || null, body: body.slice(0, MAX.comment) });
          cBody.value = ''; toast('Comment posted');
          await load();
        } catch (err) {
          setErr(eC, cBody, err && err.code === 'forbidden' ? 'You need to be signed in to comment.' : 'Could not post the comment. Try again in a moment.');
        }
        busy = false; send.disabled = false;
      });
      commentBox.append(form);
      syncCommentSelect(true);
    }

    /* -- loading -- */
    async function load() {
      try {
        // Ratings are a nicety: if they cannot load, the rest of the page still works.
        const [t2, releases, comments, ratings] = await Promise.all([S.api.getTrack(T.id), S.api.listReleases(T.id), S.api.listComments(T.id),
          S.api.listRatings ? S.api.listRatings(T.id).catch(() => T.ratings) : Promise.resolve(T.ratings)]);
        if (!alive()) return;
        if (!t2) { showMissing('Track not found', 'This track was deleted.'); return; }
        T.track = t2; T.releases = releases; T.comments = comments; T.ratings = ratings; T.loaded = true;
        setBanner('');
        if (T.selectedId && !relById(T.selectedId)) T.selectedId = null;
        chooseSelection();
        renderHead(); renderRating(); renderBar(); renderPanel(); renderHistory(); renderComments();
        ensureAddForm(); syncCommentSelect(false);
      } catch (e) {
        if (!alive()) return;
        setBanner('Could not load this track. Reload to try again.');
      }
    }

    S.refresh = load;
    buildCommentForm();
    renderHead(); renderRating(); renderBar(); renderPanel(); renderHistory(); renderComments();
    panel.replaceChildren(h('p', { class: 'loading', text: 'Loading releases…' }));
    load();
    focusHeading(head.querySelector('h2'));
  }

  /* ---------- your collections: the home page links straight here ---------- */
  function showCollections(token) {
    const v = S.view;
    if (!S.me.id) {
      document.title = 'Your collections · Polytrack Codes';
      const hd = h('h2', { class: 'page-title', text: 'Your collections' });
      v.append(h('a', { class: 'crumb', href: '#/', text: '← All tracks' }), h('div', { class: 'head-row' }, hd),
        emptyCard('Sign in to keep collections', 'Collections group your own tracks. Sign in with the box at the top of the page, then open Collections again.',
          h('a', { class: 'btn ghost small', href: '#/', text: 'Back to tracks' })));
      focusHeading(hd);
      return;
    }
    showUser({ id: S.me.id }, token, true);
  }

  /* ---------- user page: one driver's tracks and collections ---------- */
  async function showUser(ru, token, onlyCollections) {
    const v = S.view;
    v.append(h('p', { class: 'loading', text: 'Loading page…' }));
    let tracks = [], name = '';
    try {
      const ps = await S.api.profiles([ru.id]).catch(() => ({}));
      name = (ps[ru.id] && ps[ru.id].name) || '';
      tracks = await S.api.listUserTracks(ru.id);
    } catch (e) {
      if (token !== S.nav) return;
      v.textContent = '';
      setBanner('Could not load this page. Reload to try again.');
      const hd = h('h2', { class: 'page-title', text: 'Page unavailable' });
      v.append(h('a', { class: 'crumb', href: '#/', text: '← All tracks' }), h('div', { class: 'head-row' }, hd),
        emptyCard('Page unavailable', 'The tracks could not be loaded. Reload to try again.'));
      focusHeading(hd);
      return;
    }
    if (token !== S.nav) return;
    v.textContent = '';
    buildUserPage(ru.id, name, tracks, token, onlyCollections);
  }

  function buildUserPage(userId, name, initialTracks, token, onlyCollections) {
    const U = { tracks: initialTracks || [], extraTracks: [], myTracks: [], collections: [], members: [],
      collectionsOk: true, editing: null };
    const isMe = () => !!S.me.id && S.me.id === userId;
    // A public collection by someone else accepts tracks from any signed-in driver.
    const canContribute = (c) => !isMe() && c.isPublic && !!S.me.id;
    const canRemove = (c, t) => isMe() || (c.isPublic && t.authorId === S.me.id);
    const alive = () => token === S.nav && S.user === U;
    const displayName = () => name || 'Driver';

    const root = h('div', { class: 'user-page' });
    const head = h('section', { class: 'uhead', 'aria-label': 'Driver' });
    const stats = h('p', { class: 'stats', id: 'u-stats' });
    const collFormBox = h('div', {});
    const collBox = h('div', { class: 'coll-list' });
    const collSection = h('section', { class: 'u-collections', 'aria-label': 'Collections' },
      h('h3', { class: 'section-title', text: 'Collections' }), collFormBox, collBox);
    const tracksTitle = h('h3', { class: 'section-title' });
    const trackList = h('ul', { class: 'tracks', id: 'u-tracks' });

    root.append(h('a', { class: 'crumb', href: '#/', text: '← All tracks' }), head);
    if (!onlyCollections) root.append(stats);
    root.append(collSection);
    if (!onlyCollections) root.append(tracksTitle, trackList);
    S.view.append(root);
    S.user = U;

    /* -- header -- */
    function renderHead() {
      head.textContent = '';
      const nm = displayName();
      document.title = (onlyCollections ? 'Your collections' : nm) + ' · Polytrack Codes';
      const title = h('h2', { class: 'page-title', id: 'u-name', text: onlyCollections ? 'Your collections' : nm });
      const acts = h('div', { class: 'actions' });
      if (isMe()) acts.append(h('a', { class: 'btn small', href: '#/new', text: 'New track' }));
      else if (isHidden(userId)) {
        const show = h('button', { class: 'btn small', type: 'button', text: 'Show this driver again' });
        show.addEventListener('click', () => { setHidden(userId, false); route(true); });
        acts.append(show);
      } else {
        const hideB = hideDriverButton(userId, nm);
        if (hideB) acts.append(hideB);
      }
      head.append(h('div', { class: 'head-row' }, title, acts));
      head.append(h('p', { class: 'meta', text: onlyCollections
        ? 'Group your own tracks into a collection. Tick Public to show it on your page and let other drivers add their own tracks.'
        : isMe()
        ? 'This is your page: everything you have shared, and the collections you have sorted it into.'
        : (isHidden(userId)
          ? 'You hid this driver, so their tracks are filtered out of lists. Their page is still shown here.'
          : 'Tracks and collections shared by this driver.') }));
    }

    function renderStats() {
      const t = U.tracks;
      stats.textContent = plural(t.length, 'track') + ' · ' + plural(t.reduce((n, x) => n + x.releaseCount, 0), 'release') + ' · ' +
        plural(t.reduce((n, x) => n + x.commentCount, 0), 'comment') +
        (U.collectionsOk ? ' · ' + plural(U.collections.length, 'collection') : '');
    }

    const shownTracks = () => U.tracks.filter((t) => !isHidden(t.authorId) && datedOk(t));

    function renderTracks() {
      const rows = shownTracks();
      tracksTitle.textContent = 'Tracks (' + rows.length + ')';
      trackList.textContent = '';
      if (!U.tracks.length) {
        trackList.append(h('li', {}, emptyCard('No tracks yet',
          isMe() ? 'Create a track and publish a release; it appears here and on the home page.' : 'This driver has not shared a track yet.',
          isMe() ? h('a', { class: 'btn ghost small', href: '#/new', text: 'Create a track' }) : null)));
        return;
      }
      if (!rows.length) {
        trackList.append(h('li', {}, emptyCard('No tracks to show',
          'Your hidden drivers or the “no creation date” filter hide every track on this page.')));
        return;
      }
      rows.forEach((t) => trackList.append(trackCard(t)));
      fillNames(trackList, rows.map((t) => t.authorId));
    }

    /* -- collections -- */
    const memberTracks = (cid) => {
      const all = U.tracks.concat(U.extraTracks);
      return U.members.filter((m) => m.collectionId === cid)
        .map((m) => all.find((t) => t.id === m.trackId))
        .filter((t) => !!t && !isHidden(t.authorId) && datedOk(t));
    };

    function renderCollections() {
      collSection.hidden = !isMe() && !U.collections.length && U.collectionsOk;
      collFormBox.textContent = '';
      collBox.textContent = '';
      if (isMe()) collFormBox.append(newCollectionForm());
      if (!U.collectionsOk) {
        collBox.append(h('p', { class: 'hint', text: 'Collections could not load. If the site was just updated, run supabase/update-collections.sql (see SETUP.md).' }));
        return;
      }
      if (!U.collections.length) {
        collBox.append(h('p', { class: 'hint', text: isMe() ? 'No collections yet. Group your tracks into one above.' : 'No collections yet.' }));
        return;
      }
      U.collections.forEach((c) => collBox.append(collectionCard(c)));
    }

    function newCollectionForm() {
      const nameIn = h('input', { type: 'text', id: 'coll-new-name', maxlength: MAX.collName, autocomplete: 'off', placeholder: 'e.g. My best tracks' });
      const eName = h('p', { class: 'err', role: 'alert' });
      const descIn = h('textarea', { id: 'coll-new-desc', class: 'short', maxlength: MAX.collDesc, placeholder: 'What ties these tracks together? (optional)' });
      const pubIn = h('input', { type: 'checkbox', id: 'coll-new-public' });
      const pubBox = h('div', { class: 'field' },
        h('label', { class: 'check' }, pubIn,
          h('span', { text: 'Public: show it to everyone and let other drivers add their own tracks' })));
      const submit = h('button', { class: 'btn', type: 'submit', text: 'Create collection' });
      const form = h('form', { class: 'form coll-form', novalidate: true },
        h('h3', { class: 'form-title', text: 'New collection' }),
        field('Collection name', nameIn, eName),
        field('Description (optional)', descIn),
        pubBox,
        h('div', { class: 'submit-row' }, submit));
      let busy = false;
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (busy) return;
        const nm = nameIn.value.trim();
        if (!nm) { setErr(eName, nameIn, 'Give the collection a name.'); return; }
        setErr(eName, nameIn, '');
        busy = true; submit.disabled = true;
        try {
          await S.api.createCollection({ name: nm.slice(0, MAX.collName), description: descIn.value.trim().slice(0, MAX.collDesc), isPublic: pubIn.checked });
          nameIn.value = ''; descIn.value = ''; pubIn.checked = false;
          toast('Collection created');
          await load();
        } catch (err) {
          setErr(eName, nameIn, err && err.code === 'forbidden' ? 'Sign in to create a collection.' : 'Could not create the collection. Try again in a moment.');
        }
        busy = false; submit.disabled = false;
      });
      return form;
    }

    function collectionCard(c) {
      if (U.editing === c.id) return h('section', { class: 'coll-card', 'aria-label': 'Editing collection ' + c.name }, editCollectionForm(c));
      const items = memberTracks(c.id);
      const actions = h('div', { class: 'actions' });
      if (isMe()) {
        const ren = h('button', { class: 'btn small plain', type: 'button', text: 'Edit', 'aria-label': 'Edit collection ' + c.name });
        ren.addEventListener('click', () => { U.editing = c.id; renderCollections(); });
        actions.append(ren, deleteButton('coll:' + c.id, 'collection ' + c.name, renderCollections, async () => {
          try { await S.api.deleteCollection(c.id); toast('Collection deleted'); await load(); }
          catch (e) { toast('Could not delete that collection.'); renderCollections(); }
        }));
      }
      const badge = c.isPublic ? h('span', { class: 'coll-badge pub', text: 'Public' })
        : (isMe() ? h('span', { class: 'coll-badge', text: 'Private' }) : null);
      const total = U.members.filter((m) => m.collectionId === c.id).length;
      const card = h('section', { class: 'coll-card', 'aria-label': 'Collection ' + c.name },
        h('div', { class: 'coll-head' }, h('h3', { class: 'coll-name', text: c.name }), badge,
          h('span', { class: 'meta', text: plural(total, 'track') }), actions));
      if (c.description) card.append(h('p', { class: 'desc', text: c.description }));
      if (!items.length) card.append(h('p', { class: 'hint', text: 'No tracks in this collection yet.' }));
      else {
        const ul = h('ul', { class: 'coll-tracks' });
        items.forEach((t) => {
          const li = h('li', {}, h('a', { href: '#/t/' + encodeURIComponent(t.id), text: t.name }),
            h('span', { class: 'meta', text: t.latestStable ? 'Stable v' + t.latestStable : (t.latestDev ? 'Dev v' + t.latestDev : 'No releases yet') }));
          if (canRemove(c, t)) {
            const rm = h('button', { class: 'btn small plain', type: 'button', 'aria-label': 'Remove ' + t.name + ' from ' + c.name, text: 'Remove' });
            rm.addEventListener('click', async () => {
              rm.disabled = true;
              try { await S.api.removeFromCollection(c.id, t.id); toast('Removed from ' + c.name); await load(); }
              catch (e) { toast('Could not remove that track.'); rm.disabled = false; }
            });
            li.append(rm);
          }
          ul.append(li);
        });
        card.append(ul);
      }
      if (isMe() || canContribute(c)) card.append(addToCollectionForm(c));
      return card;
    }

    function addToCollectionForm(c) {
      const mine = isMe() ? U.tracks : U.myTracks;
      // Count membership from the raw rows: a hidden track is still in the collection, so do not offer it again.
      const present = new Set(U.members.filter((m) => m.collectionId === c.id).map((m) => m.trackId));
      const pool = mine.filter((t) => !present.has(t.id));
      if (!pool.length) {
        return h('p', { class: 'hint', text: mine.length ? 'Every one of your tracks is already in this collection.'
          : 'You have no tracks to add yet.' });
      }
      const sel = h('select', { id: 'coll-add-' + c.id, 'aria-label': 'Track to add to ' + c.name },
        pool.map((t) => h('option', { value: t.id, text: t.name })));
      const add = h('button', { class: 'btn small', type: 'submit', text: 'Add track' });
      const form = h('form', { class: 'coll-add' }, h('label', { class: 'lab', for: 'coll-add-' + c.id, text: 'Add one of your tracks' }), sel, add);
      let busy = false;
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (busy) return;
        busy = true; add.disabled = true;
        try { await S.api.addToCollection(c.id, sel.value); toast('Added to ' + c.name); await load(); }
        catch (err) { toast(err && err.code === 'duplicate' ? 'That track is already in this collection.' : 'Could not add that track.'); }
        busy = false; add.disabled = false;
      });
      return form;
    }

    function editCollectionForm(c) {
      const nameIn = h('input', { type: 'text', id: 'coll-edit-name', maxlength: MAX.collName, autocomplete: 'off' });
      nameIn.value = c.name;
      const eName = h('p', { class: 'err', role: 'alert' });
      const descIn = h('textarea', { id: 'coll-edit-desc', class: 'short', maxlength: MAX.collDesc });
      descIn.value = c.description;
      const pubIn = h('input', { type: 'checkbox', id: 'coll-edit-public' });
      pubIn.checked = !!c.isPublic;
      const pubBox = h('div', { class: 'field' },
        h('label', { class: 'check' }, pubIn,
          h('span', { text: 'Public: show it to everyone and let other drivers add their own tracks' })));
      const save = h('button', { class: 'btn', type: 'submit', text: 'Save' });
      const cancel = h('button', { class: 'btn plain', type: 'button', text: 'Cancel' });
      cancel.addEventListener('click', () => { U.editing = null; renderCollections(); });
      const form = h('form', { class: 'form coll-form', novalidate: true },
        h('h3', { class: 'form-title', text: 'Edit collection' }),
        field('Collection name', nameIn, eName), field('Description (optional)', descIn), pubBox,
        h('div', { class: 'submit-row' }, save, cancel));
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const nm = nameIn.value.trim();
        if (!nm) { setErr(eName, nameIn, 'Give the collection a name.'); return; }
        setErr(eName, nameIn, '');
        save.disabled = true;
        try {
          await S.api.updateCollection(c.id, { name: nm.slice(0, MAX.collName), description: descIn.value.trim().slice(0, MAX.collDesc), isPublic: pubIn.checked });
          U.editing = null; toast('Collection saved');
          await load();
        } catch (err) {
          setErr(eName, nameIn, err && err.code === 'forbidden' ? 'Only you can edit your collections.' : 'Could not save. Try again in a moment.');
          save.disabled = false;
        }
      });
      nameIn.focus();
      return form;
    }

    /* -- loading -- */
    async function load() {
      try {
        const rows = await S.api.listUserTracks(userId);
        if (!alive()) return;
        U.tracks = rows;
      } catch (e) {
        if (!alive()) return;
        setBanner('Could not load these tracks. Reload to try again.');
      }
      try {
        const cols = await S.api.listCollections(userId);
        if (!alive()) return;
        U.collections = cols;
        const members = cols.length ? await S.api.listCollectionMembers(cols.map((c) => c.id)) : [];
        if (!alive()) return;
        U.members = members;
        // A public collection can hold tracks from other drivers; summaries fill in their names.
        const known = new Set(U.tracks.map((t) => t.id));
        const extraIds = Array.from(new Set(members.map((m) => m.trackId))).filter((id) => !known.has(id));
        U.extraTracks = extraIds.length ? await S.api.listTracksByIds(extraIds) : [];
        if (!alive()) return;
        // Viewing someone else's page, your own tracks are what you may contribute.
        U.myTracks = !isMe() && S.me.id && cols.some((c) => c.isPublic)
          ? await S.api.listUserTracks(S.me.id).catch(() => []) : [];
        if (!alive()) return;
        U.collectionsOk = true;
        setBanner('');
      } catch (e) {
        if (!alive()) return;
        U.collectionsOk = false;
      }
      if (!alive()) return;
      renderStats(); renderTracks(); renderCollections();
    }

    S.refresh = load;
    renderHead(); renderStats(); renderTracks(); renderCollections();
    load();
    focusHeading(head.querySelector('h2'));
  }

  /* ---------- routing ---------- */
  function focusHeading(el) {
    if (!el || S.firstRoute) return;
    el.setAttribute('tabindex', '-1');
    el.focus({ preventScroll: true });
  }

  function parseHash() {
    const parts = location.hash.replace(/^#\/?/, '').split('?')[0].split('/').filter(Boolean).map((x) => { try { return decodeURIComponent(x); } catch (e) { return x; } });
    if (!parts.length) return { name: 'home' };
    if (parts[0] === 'new' && parts.length === 1) return { name: 'new' };
    if (parts[0] === 'collections' && parts.length === 1) return { name: 'collections' };
    if (parts[0] === 'u' && parts[1]) return { name: 'user', id: parts[1] };
    if (parts[0] === 't' && parts[1]) return { name: 'track', id: parts[1], rid: parts[2] === 'r' && parts[3] ? parts[3] : null };
    return { name: 'missing' };
  }

  // force = true rebuilds the view even on the track page, which otherwise updates in place (keeping comment drafts).
  // Only a literal true counts, because hashchange passes an event object.
  function route(force) {
    const rt = parseHash();
    if (force !== true && rt.name === 'track' && S.track && S.track.id === rt.id && S.view.contains(S.track.root)) { S.track.onRoute(rt.rid); return; }
    const token = ++S.nav;
    S.refresh = null; S.track = null; S.user = null; S.pending = null; S.annRender = null;
    document.title = 'Polytrack Codes';
    S.view.textContent = '';
    setBanner('');
    if (!S.firstRoute) window.scrollTo(0, 0);
    if (rt.name === 'home') showHome();
    else if (rt.name === 'new') showNew();
    else if (rt.name === 'collections') showCollections(token);
    else if (rt.name === 'user') showUser(rt, token);
    else if (rt.name === 'track') showTrack(rt, token);
    else showMissing('Page not found', 'There is nothing at this address.');
    S.firstRoute = false;
  }

  /* ---------- sign in ---------- */
  function setupAuth() {
    const auth = S.auth;
    if (!auth) return;
    const form = $('auth-form'), who = $('auth-who'), msg = $('auth-msg');
    auth.user().then((u) => {
      if (u) {
        who.hidden = false;
        $('auth-label').textContent = 'Signed in' + (u.email ? ' as ' + u.email : '') + '.';
        const page = $('auth-page');
        page.href = '#/u/' + encodeURIComponent(u.id);
        page.hidden = false;
      }
      else form.hidden = false;
    });
    let mode = 'in';
    const setMode = (m) => {
      mode = m;
      const up = m === 'up';
      $('auth-name').hidden = !up;
      $('auth-pass').setAttribute('autocomplete', up ? 'new-password' : 'current-password');
      $('auth-submit').textContent = up ? 'Create account' : 'Sign in';
      $('auth-mode').textContent = up ? 'Already have an account? Sign in' : 'New here? Create an account';
      msg.textContent = '';
    };
    $('auth-mode').addEventListener('click', () => setMode(mode === 'in' ? 'up' : 'in'));
    const done = () => { (auth.reload || (() => location.reload()))(); };
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const email = $('auth-email').value.trim(), pass = $('auth-pass').value, name = $('auth-name').value.trim();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { msg.textContent = 'Enter a valid email address.'; return; }
      if (mode === 'up' && !name) { msg.textContent = 'Pick a display name so people know who shared a track.'; return; }
      if (pass.length < 8) { msg.textContent = 'Use a password of at least 8 characters.'; return; }
      $('auth-submit').disabled = true;
      msg.textContent = mode === 'up' ? 'Creating your account…' : 'Signing in…';
      const p = mode === 'up' ? auth.signUp(email, pass, name) : auth.signIn(email, pass);
      p.then((r) => {
        if (r && r.needsConfirm) { msg.textContent = 'Account created. Check your email and confirm it, then sign in.'; return; }
        done();
      }, (err) => {
        msg.textContent = err && err.message ? err.message : 'Something went wrong. Try again.';
      }).then(() => { $('auth-submit').disabled = false; });
    });
    $('auth-out').addEventListener('click', () => { auth.signOut().then(() => location.reload()); });
  }

  /* ---------- start ---------- */
  async function start() {
    S.view = $('view');
    const pt = window.polytrack;
    if (!pt) {
      const msg = window.__backendError || 'This site is not connected to a backend yet. See SETUP.md.';
      setBanner(msg);
      S.view.append(emptyCard('Not connected', msg));
      return;
    }
    S.api = pt.api; S.auth = pt.auth;
    try { S.me = await S.api.me(); } catch (e) { /* stay signed out */ }
    setupAuth();
    window.addEventListener('hashchange', route);
    S.api.subscribe(() => {
      clearTimeout(S.feedTimer);
      S.feedTimer = setTimeout(() => { if (S.refresh) S.refresh(); checkAnnouncements(); }, 300);
    });
    route();
    checkAnnouncements();
  }

  start();
})();
