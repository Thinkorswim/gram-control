import {
  hasUnseenCloseFriends,
  isReelSeen,
  replyToStory,
  setStoryLiked,
  type StoryItem,
  type StoryReel,
} from './api';

// A self-contained story player drawn over the page, laid out like
// Instagram's desktop viewer: the story in the middle, the people before and
// after it as dimmed cards on either side. It never changes the URL, so
// closing it leaves the feed exactly where it was.

const VIEWER_ID = 'gram-control-story-viewer';
// Marks the history entry the viewer adds, so Back can close it
const HISTORY_MARK = 'gramControlStoryViewer';
const VIEWER_STYLE_ID = 'gram-control-story-viewer-style';
const IMAGE_SECONDS = 5;
const HOLD_MS = 200;
// Neighbouring people shown on each side (fewer when the window is narrow)
const PEEK_COUNT = 2;
const CLOSE_FRIENDS_GREEN = 'rgb(28, 209, 79)';
const LIKE_RED = 'rgb(255, 48, 64)';
// The quick reactions Instagram offers when you start a reply
const QUICK_REACTIONS = ['😂', '😮', '😍', '😢', '👏', '🔥', '🎉', '💯'];

// The signed-in account, so replying to your own story isn't offered
const ownUserId = () => document.cookie.match(/(?:^|;\s*)ds_user_id=(\d+)/)?.[1] ?? null;

export type StoryViewerOptions = {
  reels: StoryReel[];
  startIndex: number;
  loadItems: (reel: StoryReel, upcoming: StoryReel[]) => Promise<StoryItem[]>;
  // A picture for a neighbour's card, if its stories are already loaded
  coverFor: (reel: StoryReel) => string | null;
  onItemShown: (reel: StoryReel, item: StoryItem) => void;
  onClose: () => void;
};

// Survives between openings, like Instagram's own sound setting
let muted = false;

const timeAgo = (takenAt: number) => {
  const seconds = Math.max(0, Date.now() / 1000 - takenAt);
  if (seconds < 3600) return `${Math.max(1, Math.floor(seconds / 60))}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
};

// Simple line icons, drawn to sit with Instagram's own
const ICONS = {
  close:
    '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M5 5l14 14M19 5L5 19"/></svg>',
  prev: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M15 5l-7 7 7 7"/></svg>',
  next: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M9 5l7 7-7 7"/></svg>',
  pause:
    '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><rect x="5" y="3.5" width="4.5" height="17" rx="1"/><rect x="14.5" y="3.5" width="4.5" height="17" rx="1"/></svg>',
  play: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M6.5 3.8v16.4a1 1 0 0 0 1.5.86l13.4-8.2a1 1 0 0 0 0-1.72L8 2.94a1 1 0 0 0-1.5.86z"/></svg>',
  soundOn:
    '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9.5h3.5L13 5v14l-5.5-4.5H4z" fill="currentColor"/><path d="M16.5 9a4.5 4.5 0 0 1 0 6M19 6.5a8 8 0 0 1 0 11"/></svg>',
  soundOff:
    '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9.5h3.5L13 5v14l-5.5-4.5H4z" fill="currentColor"/><path d="M16.5 9.5l5 5M21.5 9.5l-5 5"/></svg>',
  heart:
    '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M16.8 3.5c-2 0-3.6 1.1-4.8 2.9-1.2-1.8-2.8-2.9-4.8-2.9A4.9 4.9 0 0 0 2.3 8.6c0 5.6 8.1 11.4 9.7 11.9 1.6-.5 9.7-6.3 9.7-11.9a4.9 4.9 0 0 0-4.9-5.1z"/></svg>',
  heartFilled:
    '<svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M16.8 3.5c-2 0-3.6 1.1-4.8 2.9-1.2-1.8-2.8-2.9-4.8-2.9A4.9 4.9 0 0 0 2.3 8.6c0 5.6 8.1 11.4 9.7 11.9 1.6-.5 9.7-6.3 9.7-11.9a4.9 4.9 0 0 0-4.9-5.1z"/></svg>',
  star: '<svg viewBox="0 0 24 24" width="11" height="11" fill="currentColor"><path d="M12 2.5l2.9 6.1 6.6.8-4.9 4.6 1.3 6.6L12 17.3l-5.9 3.3 1.3-6.6-4.9-4.6 6.6-.8z"/></svg>',
};

const ensureStyle = () => {
  if (document.getElementById(VIEWER_STYLE_ID)) return;
  const v = `#${VIEWER_ID}`;
  const style = document.createElement('style');
  style.id = VIEWER_STYLE_ID;
  // --h is the story's height; everything else scales from it
  style.textContent = `
${v} { position: fixed; inset: 0; z-index: 2147483000; background: rgb(26, 26, 26); color: #fff;
  font: 14px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  user-select: none; -webkit-user-select: none;
  --h: min(calc(100vh - 32px), calc((100vw - 140px) * 16 / 9)); }
${v} button { font: inherit; color: inherit; background: none; border: 0; padding: 0; margin: 0;
  cursor: pointer; display: flex; align-items: center; justify-content: center; }
${v} svg { display: block; pointer-events: none; }
${v} .gcv-close { position: absolute; top: 12px; right: 12px; z-index: 3; width: 40px; height: 40px; }
${v} .gcv-stage { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
  gap: 64px; overflow: hidden; }
${v} .gcv-side { flex: 1 1 0; min-width: 0; display: flex; align-items: center; gap: 32px; overflow: hidden; }
${v} .gcv-side-prev { justify-content: flex-end; }
${v} .gcv-side-next { justify-content: flex-start; }
${v} .gcv-peek { position: relative; flex: 0 0 auto; width: calc(var(--h) * 0.225); height: calc(var(--h) * 0.4);
  border-radius: 8px; overflow: hidden; background: rgb(38, 38, 38) center / cover no-repeat; cursor: pointer; }
${v} .gcv-peek[hidden] { display: none; }
${v} .gcv-peek::before { content: ""; position: absolute; inset: 0; background: rgba(0, 0, 0, 0.55); }
${v} .gcv-peek-body { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center;
  justify-content: center; gap: 4px; text-align: center; padding: 8px; }
${v} .gcv-peek-ring { width: 66px; height: 66px; box-sizing: border-box; padding: 2.5px; border-radius: 50%;
  margin-bottom: 6px; background: linear-gradient(45deg, #ffd600 12%, #ff9f00 28%, #ff2d43 50%, #df00a9 72%, #d300c5 88%); }
${v} .gcv-peek-ring.gcv-cf { background: ${CLOSE_FRIENDS_GREEN}; }
${v} .gcv-peek-ring.gcv-seen { background: none; }
${v} .gcv-peek-ring img { width: 100%; height: 100%; box-sizing: border-box; border-radius: 50%;
  border: 2.5px solid rgb(38, 38, 38); object-fit: cover; display: block; }
${v} .gcv-peek-name { font-weight: 600; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
${v} .gcv-peek-time { color: rgba(255, 255, 255, 0.7); }
${v} .gcv-card-wrap { position: relative; flex: 0 0 auto; width: calc(var(--h) * 9 / 16); height: var(--h); }
${v} .gcv-card { position: absolute; inset: 0; border-radius: 8px; overflow: hidden; background: #000; }
${v} .gcv-step { position: absolute; top: 50%; z-index: 2; width: 26px; height: 26px; margin-top: -13px;
  border-radius: 50%; background: rgba(255, 255, 255, 0.7); color: rgb(38, 38, 38); }
${v} .gcv-step:hover { background: rgba(255, 255, 255, 0.95); }
${v} .gcv-step[hidden] { display: none; }
${v} .gcv-step-prev { left: -45px; }
${v} .gcv-step-next { right: -45px; }
${v} .gcv-media { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; }
${v} .gcv-media img, ${v} .gcv-media video { width: 100%; height: 100%; object-fit: contain; display: block; }
${v} .gcv-top { position: absolute; top: 0; left: 0; right: 0; z-index: 2; padding: 16px 16px 32px;
  background: linear-gradient(rgba(0, 0, 0, 0.5), rgba(0, 0, 0, 0)); }
${v} .gcv-bars { display: flex; gap: 4px; margin-bottom: 12px; }
${v} .gcv-bar { flex: 1; height: 2px; border-radius: 1px; background: rgba(255, 255, 255, 0.35); overflow: hidden; }
${v} .gcv-bar span { display: block; height: 100%; width: 0; background: #fff; }
${v} .gcv-head { display: flex; align-items: center; gap: 8px; min-width: 0; }
${v} .gcv-avatar { flex: 0 0 auto; width: 32px; height: 32px; border-radius: 50%; object-fit: cover; }
${v} .gcv-user { font-weight: 600; color: #fff; text-decoration: none; overflow: hidden; text-overflow: ellipsis;
  white-space: nowrap; }
${v} .gcv-time { flex: 0 0 auto; color: rgba(255, 255, 255, 0.7); }
${v} .gcv-cf-badge { flex: 0 0 auto; display: inline-flex; align-items: center; gap: 3px; padding: 2px 7px 2px 6px;
  border-radius: 10px; background: ${CLOSE_FRIENDS_GREEN}; color: #fff; font-size: 12px; font-weight: 600; }
${v} .gcv-cf-badge[hidden] { display: none; }
${v} .gcv-spacer { flex: 1; }
${v} .gcv-icon { flex: 0 0 auto; width: 32px; height: 32px; }
${v} .gcv-icon[hidden] { display: none; }
${v} .gcv-tap { position: absolute; top: 80px; bottom: 72px; z-index: 1; }
${v} .gcv-foot { position: absolute; left: 0; right: 0; bottom: 0; z-index: 2; display: flex; align-items: center;
  gap: 16px; padding: 32px 16px 16px; background: linear-gradient(rgba(0, 0, 0, 0), rgba(0, 0, 0, 0.45)); }
${v} .gcv-foot[hidden] { display: none; }
${v} .gcv-reply { flex: 1; min-width: 0; height: 44px; box-sizing: border-box; padding: 0 16px; border-radius: 22px;
  border: 1px solid rgba(255, 255, 255, 0.7); background: transparent; color: #fff; font: inherit; outline: none;
  user-select: text; -webkit-user-select: text; }
${v} .gcv-reply::placeholder { color: rgba(255, 255, 255, 0.85); }
${v} .gcv-reply:focus { border-color: #fff; }
${v} .gcv-reply[hidden] { display: none; }
${v} .gcv-foot .gcv-icon { width: 28px; height: 40px; }
${v} .gcv-like.gcv-liked { color: ${LIKE_RED}; }
${v} .gcv-send-text { flex: 0 0 auto; font-weight: 600; padding: 0 2px; }
${v} .gcv-send-text[hidden] { display: none; }
${v} .gcv-reactions { position: absolute; inset: 0; z-index: 1; display: flex; flex-direction: column;
  align-items: center; justify-content: center; gap: 20px; background: rgba(0, 0, 0, 0.65); }
${v} .gcv-reactions[hidden] { display: none; }
${v} .gcv-reactions-title { font-size: 16px; font-weight: 600; }
${v} .gcv-reactions-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 20px 28px; }
${v} .gcv-reactions-grid button { font-size: 36px; line-height: 1; transition: transform 0.1s; }
${v} .gcv-reactions-grid button:hover { transform: scale(1.15); }
${v} .gcv-toast { position: absolute; left: 50%; bottom: 84px; z-index: 3; transform: translateX(-50%);
  padding: 8px 14px; border-radius: 8px; background: rgba(38, 38, 38, 0.95); font-size: 14px; white-space: nowrap;
  pointer-events: none; }
${v} .gcv-toast[hidden] { display: none; }
${v} .gcv-tap-prev { left: 0; width: 35%; }
${v} .gcv-tap-next { right: 0; width: 65%; }
${v} .gcv-status { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
  padding: 24px; text-align: center; pointer-events: none; }
${v} .gcv-status[hidden] { display: none; }
${v} .gcv-spinner { width: 32px; height: 32px; border-radius: 50%; border: 3px solid rgba(255, 255, 255, 0.3);
  border-top-color: #fff; animation: gcv-spin 0.8s linear infinite; }
@keyframes gcv-spin { to { transform: rotate(360deg); } }
@media (max-width: 600px) {
  ${v} { background: #000; }
  ${v} .gcv-side, ${v} .gcv-step { display: none; }
  ${v} .gcv-stage { gap: 0; }
  ${v} .gcv-card-wrap { width: 100vw; height: 100%; }
  ${v} .gcv-card { border-radius: 0; }
  ${v} .gcv-close { top: 30px; right: 6px; }
  ${v} .gcv-top { padding-right: 52px; }
  ${v} .gcv-foot { padding-bottom: max(16px, env(safe-area-inset-bottom)); }
}`;
  (document.head || document.documentElement).appendChild(style);
};

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string) => {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

const iconButton = (className: string, icon: string, label: string) => {
  const button = el('button', className);
  button.type = 'button';
  button.innerHTML = icon;
  button.setAttribute('aria-label', label);
  return button;
};

export const openStoryViewer = (options: StoryViewerOptions) => {
  document.getElementById(VIEWER_ID)?.remove();
  ensureStyle();

  const { reels } = options;
  let reelIndex = options.startIndex;
  let items: StoryItem[] = [];
  let itemIndex = 0;
  let token = 0;
  let paused = false;
  let elapsed = 0; // seconds into the current image
  let lastFrame = 0;
  let frameHandle = 0;
  let video: HTMLVideoElement | null = null;
  let mediaReady = false;
  let closed = false;

  // ---- DOM ----
  const root = el('div', '');
  root.id = VIEWER_ID;
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'true');
  root.setAttribute('aria-label', 'Stories');

  const closeButton = iconButton('gcv-close', ICONS.close, 'Close');
  const stage = el('div', 'gcv-stage');
  const sidePrev = el('div', 'gcv-side gcv-side-prev');
  const sideNext = el('div', 'gcv-side gcv-side-next');
  const cardWrap = el('div', 'gcv-card-wrap');
  const card = el('div', 'gcv-card');
  const stepPrev = iconButton('gcv-step gcv-step-prev', ICONS.prev, 'Previous');
  const stepNext = iconButton('gcv-step gcv-step-next', ICONS.next, 'Next');

  const media = el('div', 'gcv-media');
  const top = el('div', 'gcv-top');
  const bars = el('div', 'gcv-bars');
  const head = el('div', 'gcv-head');
  const avatar = el('img', 'gcv-avatar');
  avatar.alt = '';
  const user = el('a', 'gcv-user');
  const time = el('span', 'gcv-time');
  const closeFriendsBadge = el('span', 'gcv-cf-badge');
  closeFriendsBadge.innerHTML = ICONS.star;
  closeFriendsBadge.append('Close Friends');
  const pauseButton = iconButton('gcv-icon', ICONS.pause, 'Pause');
  const muteButton = iconButton('gcv-icon', ICONS.soundOn, 'Mute');
  head.append(avatar, user, time, closeFriendsBadge, el('span', 'gcv-spacer'), pauseButton, muteButton);
  top.append(bars, head);
  const tapPrev = el('div', 'gcv-tap gcv-tap-prev');
  const tapNext = el('div', 'gcv-tap gcv-tap-next');
  const status = el('div', 'gcv-status');

  // Reply field, like and send, as under Instagram's own stories
  const reactions = el('div', 'gcv-reactions');
  reactions.hidden = true;
  const reactionGrid = el('div', 'gcv-reactions-grid');
  for (const emoji of QUICK_REACTIONS) {
    const button = el('button', '', emoji);
    button.type = 'button';
    button.setAttribute('aria-label', `React ${emoji}`);
    // Keep focus in the reply field so the panel doesn't close before the click
    button.addEventListener('pointerdown', (event) => event.preventDefault());
    button.addEventListener('click', () => sendReply({ emoji }));
    reactionGrid.appendChild(button);
  }
  reactions.append(el('div', 'gcv-reactions-title', 'Quick reactions'), reactionGrid);
  const foot = el('div', 'gcv-foot');
  const replyInput = el('input', 'gcv-reply');
  replyInput.type = 'text';
  replyInput.maxLength = 1000;
  replyInput.autocomplete = 'off';
  const likeButton = iconButton('gcv-icon gcv-like', ICONS.heart, 'Like');
  const sendText = el('button', 'gcv-send-text', 'Send');
  sendText.type = 'button';
  sendText.hidden = true;
  sendText.addEventListener('pointerdown', (event) => event.preventDefault());
  foot.append(replyInput, sendText, likeButton);
  const toast = el('div', 'gcv-toast');
  toast.hidden = true;

  card.append(media, top, tapPrev, tapNext, reactions, foot, toast, status);
  cardWrap.append(card, stepPrev, stepNext);
  stage.append(sidePrev, cardWrap, sideNext);
  root.append(stage, closeButton);

  // ---- helpers ----
  let toastTimer = 0;
  const showToast = (text: string) => {
    toast.textContent = text;
    toast.hidden = false;
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => (toast.hidden = true), 2000);
  };

  const updateFoot = () => {
    const reel = reels[reelIndex];
    const item = items[itemIndex];
    const own = reel.ownerId === ownUserId();
    foot.hidden = !item || own;
    if (!item) return;
    replyInput.hidden = !item.canReply;
    replyInput.placeholder = `Reply to ${reel.username}...`;
    likeButton.innerHTML = item.liked ? ICONS.heartFilled : ICONS.heart;
    likeButton.classList.toggle('gcv-liked', item.liked);
    likeButton.setAttribute('aria-label', item.liked ? 'Unlike' : 'Like');
    const typing = replyInput.value.trim() !== '';
    sendText.hidden = !typing;
    likeButton.hidden = typing;
  };

  const setStatus = (content: 'loading' | string | null) => {
    status.replaceChildren();
    status.hidden = content === null;
    if (content === 'loading') status.appendChild(el('div', 'gcv-spinner'));
    else if (content) status.textContent = content;
  };

  const updateControls = () => {
    pauseButton.innerHTML = paused ? ICONS.play : ICONS.pause;
    pauseButton.setAttribute('aria-label', paused ? 'Play' : 'Pause');
    muteButton.innerHTML = muted ? ICONS.soundOff : ICONS.soundOn;
    muteButton.setAttribute('aria-label', muted ? 'Unmute' : 'Mute');
    muteButton.hidden = !video;
    stepPrev.hidden = reelIndex === 0 && itemIndex === 0;
  };

  const setProgress = (fraction: number) => {
    Array.from(bars.children).forEach((bar, i) => {
      const fill = bar.firstElementChild as HTMLElement;
      fill.style.width =
        i < itemIndex ? '100%' : i === itemIndex ? `${Math.min(1, fraction) * 100}%` : '0%';
    });
  };

  const stopMedia = () => {
    if (video) {
      video.pause();
      video.removeAttribute('src');
      video.load();
    }
    video = null;
    media.replaceChildren();
  };

  // Dimmed cards for the people before and after, like Instagram's
  const peekCard = (index: number) => {
    const reel = reels[index];
    const peek = el('div', 'gcv-peek');
    peek.setAttribute('role', 'button');
    peek.setAttribute('aria-label', `Stories by ${reel.username}`);
    const cover = options.coverFor(reel);
    if (cover) peek.style.backgroundImage = `url("${cover.replace(/"/g, '%22')}")`;
    const body = el('div', 'gcv-peek-body');
    const ring = el('div', 'gcv-peek-ring');
    if (isReelSeen(reel)) ring.classList.add('gcv-seen');
    else if (hasUnseenCloseFriends(reel)) ring.classList.add('gcv-cf');
    const img = el('img', '');
    img.src = reel.avatar;
    img.alt = '';
    ring.appendChild(img);
    body.append(ring, el('div', 'gcv-peek-name', reel.username), el('div', 'gcv-peek-time', timeAgo(reel.latest)));
    peek.appendChild(body);
    peek.addEventListener('click', () => showReel(index, 'unseen'));
    return peek;
  };

  const renderPeeks = () => {
    const before: HTMLElement[] = [];
    const after: HTMLElement[] = [];
    for (let i = 1; i <= PEEK_COUNT; i++) {
      if (reelIndex - i >= 0) before.push(peekCard(reelIndex - i));
      if (reelIndex + i < reels.length) after.push(peekCard(reelIndex + i));
    }
    // The person next to the story first, further ones outward
    sidePrev.replaceChildren(...before.reverse());
    sideNext.replaceChildren(...after);
    fitPeeks();
  };

  // Show only the side cards that fit whole; a cut-off card looks broken
  const fitPeeks = () => {
    for (const side of [sidePrev, sideNext]) {
      const cards = Array.from(side.children) as HTMLElement[];
      cards.forEach((card) => (card.hidden = false));
      const room = side.clientWidth;
      const nearestFirst = side === sidePrev ? [...cards].reverse() : cards;
      let used = 0;
      for (const card of nearestFirst) {
        used += card.offsetWidth + (used ? 32 : 0);
        card.hidden = used > room;
      }
    }
  };

  // ---- playback ----
  const tick = (now: number) => {
    frameHandle = requestAnimationFrame(tick);
    const delta = lastFrame ? (now - lastFrame) / 1000 : 0;
    lastFrame = now;
    if (!mediaReady) return;
    if (video) {
      const total = video.duration || items[itemIndex]?.duration || 1;
      setProgress(video.currentTime / total);
      return;
    }
    if (!paused) elapsed += Math.min(delta, 0.25);
    setProgress(elapsed / IMAGE_SECONDS);
    if (elapsed >= IMAGE_SECONDS) next();
  };

  const showItem = (index: number) => {
    stopMedia();
    itemIndex = index;
    elapsed = 0;
    mediaReady = false;
    const reel = reels[reelIndex];
    const item = items[index];
    time.textContent = timeAgo(item.takenAt);
    // The story list also names the newest close friends story by its time
    closeFriendsBadge.hidden = !(item.closeFriends || item.takenAt === reel.latestCloseFriends);
    setProgress(0);
    setStatus('loading');
    updateFoot();
    const current = token;

    const ready = () => {
      if (current !== token || mediaReady) return;
      mediaReady = true;
      setStatus(null);
      options.onItemShown(reel, item);
    };

    if (item.video) {
      const v = document.createElement('video');
      v.playsInline = true;
      v.muted = muted;
      v.poster = item.image;
      v.src = item.video;
      v.addEventListener('playing', ready);
      v.addEventListener('ended', () => current === token && next());
      v.addEventListener('error', () => current === token && setStatus('This story could not be played.'));
      video = v;
      media.appendChild(v);
      if (!paused) {
        v.play().catch(() => {
          // Autoplay with sound refused: retry muted
          if (current !== token) return;
          muted = true;
          v.muted = true;
          updateControls();
          v.play().catch(() => undefined);
        });
      }
    } else {
      const img = document.createElement('img');
      img.alt = '';
      img.addEventListener('load', ready);
      img.addEventListener('error', () => current === token && setStatus('This story could not be loaded.'));
      img.src = item.image;
      media.appendChild(img);
    }

    // Warm up the next picture so taps feel instant
    const upcoming = items[index + 1];
    if (upcoming) new Image().src = upcoming.image;
    updateControls();
  };

  const showReel = async (index: number, start: 'unseen' | 'last') => {
    const current = ++token;
    stopMedia();
    reelIndex = index;
    const reel = reels[index];
    avatar.src = reel.avatar;
    user.textContent = reel.username;
    user.href = `/${encodeURIComponent(reel.username)}/`;
    time.textContent = '';
    closeFriendsBadge.hidden = true;
    bars.replaceChildren();
    items = [];
    itemIndex = 0;
    replyInput.value = '';
    replyInput.blur();
    updateFoot();
    setStatus('loading');
    updateControls();
    renderPeeks();

    let loaded: StoryItem[];
    try {
      // Fetch the person before along with the ones after, so both side
      // cards can show a picture
      const neighbours = index > 0 ? [reels[index - 1], ...reels.slice(index + 1)] : reels.slice(index + 1);
      loaded = await options.loadItems(reel, neighbours);
    } catch (error) {
      console.error('Error loading stories:', error);
      if (current === token) setStatus('Stories could not be loaded.');
      return;
    }
    if (current !== token || closed) return;
    if (loaded.length === 0) {
      // Expired since the list was fetched
      if (index < reels.length - 1) showReel(index + 1, 'unseen');
      else close();
      return;
    }

    items = loaded;
    bars.replaceChildren(
      ...items.map(() => {
        const bar = el('div', 'gcv-bar');
        bar.appendChild(document.createElement('span'));
        return bar;
      })
    );
    let first = 0;
    if (start === 'last') first = items.length - 1;
    else first = Math.max(0, items.findIndex((item) => item.takenAt > reel.seen));
    showItem(first);
    // Neighbours' cards can show their pictures once those have loaded
    renderPeeks();
  };

  // One story at a time; the next person only after this person's last story
  const next = () => {
    if (items.length && itemIndex < items.length - 1) showItem(itemIndex + 1);
    else if (reelIndex < reels.length - 1) showReel(reelIndex + 1, 'unseen');
    else close();
  };

  const prev = () => {
    if (itemIndex > 0) showItem(itemIndex - 1);
    else if (reelIndex > 0) showReel(reelIndex - 1, 'last');
    else if (items.length) showItem(0);
  };

  const setPaused = (value: boolean) => {
    paused = value;
    if (video) {
      if (paused) video.pause();
      else video.play().catch(() => undefined);
    }
    updateControls();
  };

  // ---- liking and replying ----
  const toggleLike = () => {
    const item = items[itemIndex];
    if (!item) return;
    const liked = !item.liked;
    item.liked = liked;
    updateFoot();
    setStoryLiked(item, liked).catch((error) => {
      console.error('Error liking story:', error);
      item.liked = !liked;
      if (items[itemIndex] === item) updateFoot();
      showToast("Couldn't like this story");
    });
  };

  // Typing a reply pauses the story, as on Instagram
  let pausedBeforeReply = false;
  const sendReply = (reply: { text: string } | { emoji: string }) => {
    const reel = reels[reelIndex];
    const item = items[itemIndex];
    if (!item) return;
    replyInput.value = '';
    replyInput.blur();
    replyToStory(reel, item, reply)
      .then(() => showToast('emoji' in reply ? 'Reaction sent' : 'Message sent'))
      .catch((error) => {
        console.error('Error replying to story:', error);
        showToast("Couldn't send your reply");
      });
  };
  const sendTyped = () => {
    const text = replyInput.value.trim();
    if (text) sendReply({ text });
  };

  replyInput.addEventListener('focus', () => {
    pausedBeforeReply = paused;
    setPaused(true);
    reactions.hidden = replyInput.value.trim() !== '';
  });
  replyInput.addEventListener('blur', () => {
    reactions.hidden = true;
    updateFoot();
    if (!pausedBeforeReply && replyInput.value.trim() === '') setPaused(false);
  });
  replyInput.addEventListener('input', () => {
    reactions.hidden = replyInput.value.trim() !== '';
    updateFoot();
  });
  // A click on the dimmed panel (not an emoji) closes it
  reactions.addEventListener('click', (event) => {
    if (event.target === reactions || event.target === reactionGrid) replyInput.blur();
  });
  likeButton.addEventListener('click', toggleLike);
  sendText.addEventListener('click', sendTyped);

  // ---- input ----
  let holdTimer = 0;
  let held = false;
  let wasPaused = false;
  const onPointerDown = (event: PointerEvent) => {
    if (event.button !== 0) return;
    held = false;
    wasPaused = paused;
    holdTimer = window.setTimeout(() => {
      held = true;
      setPaused(true);
    }, HOLD_MS);
  };
  const onPointerUp = (side: 'prev' | 'next') => (event: PointerEvent) => {
    if (event.button !== 0) return;
    window.clearTimeout(holdTimer);
    if (held) {
      held = false;
      if (!wasPaused) setPaused(false);
      return;
    }
    if (side === 'prev') prev();
    else next();
  };
  for (const [area, side] of [[tapPrev, 'prev'], [tapNext, 'next']] as const) {
    area.addEventListener('pointerdown', onPointerDown);
    area.addEventListener('pointerup', onPointerUp(side));
    area.addEventListener('pointerleave', () => {
      window.clearTimeout(holdTimer);
      if (held) {
        held = false;
        if (!wasPaused) setPaused(false);
      }
    });
  }

  closeButton.addEventListener('click', () => close());
  stepPrev.addEventListener('click', prev);
  stepNext.addEventListener('click', next);
  pauseButton.addEventListener('click', () => setPaused(!paused));
  muteButton.addEventListener('click', () => {
    muted = !muted;
    if (video) video.muted = muted;
    updateControls();
  });
  // A click on the empty background closes, as on Instagram
  root.addEventListener('click', (event) => {
    if (event.target === root || event.target === stage || event.target === sidePrev || event.target === sideNext) {
      close();
    }
  });

  // Capture keys before Instagram's own shortcuts see them
  const onKey = (event: KeyboardEvent) => {
    // While typing a reply, keys belong to the field; only keep them from
    // reaching Instagram's own shortcuts
    if (event.target === replyInput) {
      event.stopPropagation();
      if (event.key === 'Escape') {
        event.preventDefault();
        replyInput.blur();
      } else if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        sendTyped();
      }
      return;
    }
    const keys: Record<string, () => void> = {
      Escape: () => close(),
      ArrowLeft: prev,
      ArrowRight: next,
      ' ': () => setPaused(!paused),
    };
    const action = keys[event.key];
    if (!action) return;
    event.preventDefault();
    event.stopPropagation();
    action();
  };

  // Stop when the tab is hidden so a story isn't "watched" in the background
  const onVisibility = () => {
    if (document.hidden && !paused) setPaused(true);
  };

  const previousOverflow = document.documentElement.style.overflow;

  // Back (Android's button, or the browser's) should close the viewer, not
  // leave the feed. The viewer gets its own history entry at the same URL;
  // Back pops it and closes, and closing any other way pops it ourselves.
  // Neither pop concerns Instagram, so we stop them reaching its router. That
  // works in Firefox; Chrome gives each world its own popstate, so Instagram
  // still sees them there, which it handles as a no-op (same URL).
  const ownEntryIsCurrent = () => {
    try {
      return history.state?.[HISTORY_MARK] === true;
    } catch {
      return false;
    }
  };
  const swallowPop = (event: PopStateEvent) => event.stopImmediatePropagation();
  const onPopState = (event: PopStateEvent) => {
    swallowPop(event);
    close(true);
  };

  function close(fromHistory = false) {
    if (closed) return;
    closed = true;
    window.removeEventListener('popstate', onPopState, true);
    if (!fromHistory && ownEntryIsCurrent()) {
      window.addEventListener('popstate', swallowPop, { capture: true, once: true });
      history.back();
    }
    token++;
    cancelAnimationFrame(frameHandle);
    window.clearTimeout(toastTimer);
    stopMedia();
    window.removeEventListener('keydown', onKey, true);
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('resize', fitPeeks);
    document.documentElement.style.overflow = previousOverflow;
    root.remove();
    options.onClose();
  }

  history.pushState({ [HISTORY_MARK]: true }, '');
  // Capture runs before Instagram's own popstate listener on window
  window.addEventListener('popstate', onPopState, true);
  window.addEventListener('keydown', onKey, true);
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('resize', fitPeeks);
  document.documentElement.style.overflow = 'hidden';
  document.body.appendChild(root);
  frameHandle = requestAnimationFrame(tick);
  showReel(reelIndex, 'unseen');

  return { close };
};
