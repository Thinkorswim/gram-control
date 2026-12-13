import {
  fetchStoryItems,
  fetchStoryTray,
  hasUnseenCloseFriends,
  isReelSeen,
  markStorySeen,
  type StoryItem,
  type StoryReel,
} from './api';
import { openStoryViewer } from './viewer';

// "Disable Recommendations" keeps users on Instagram's Following feed. For
// some accounts that feed has no story tray, leaving no way to reach stories.
// When that happens we draw our own row above the posts and play stories in
// our own viewer, using Instagram's API for the data. Nothing here goes
// through Instagram's router or story pages.

const ROW_ID = 'gram-control-story-row';
const ROW_STYLE_ID = 'gram-control-story-row-style';
// How long Instagram gets to render its own tray before ours replaces it
const NATIVE_TRAY_GRACE_MS = 2500;
// How many people's stories to fetch per request
const ITEM_BATCH = 4;

export type StoryRowOptions = {
  ctx: { setTimeout: (handler: () => void, timeout?: number) => number };
  // Settings say the row may be used (the URL is checked here)
  isEnabled: () => boolean;
  // The Following feed had no tray last time: skip the wait
  remembered: boolean;
  // Testing aid: hide Instagram's tray and always use ours
  forced: boolean;
  remember: (needed: boolean) => void;
};

// native: Instagram's tray turned out to show stories after all
type State = 'idle' | 'waiting' | 'loading' | 'shown' | 'empty' | 'native';

export const createStoryRow = (options: StoryRowOptions) => {
  const { ctx, forced } = options;
  let remembered = options.remembered;
  let state: State = 'idle';
  let row: HTMLElement | null = null;
  let reels: StoryReel[] = [];
  let itemCache = new Map<string, Promise<StoryItem[]>>();
  // The same stories once they have arrived, for the viewer's side cards
  let loadedItems = new Map<string, StoryItem[]>();

  const isFollowingFeed = () =>
    (location.pathname === '/' || location.pathname === '') &&
    new URLSearchParams(location.search).get('variant') === 'following';

  // Story tiles in Instagram's tray are buttons; suggested accounts are links
  // and the leading spacer is empty. The desktop tray wraps each tile in an
  // <li>; the mobile tray has no list, and its tiles are role="button" divs.
  const nativeTiles = (): Element[] => {
    if (forced) return [];
    const tray = document.querySelector('[data-pagelet="story_tray"]');
    if (!tray) return [];
    const items = Array.from(tray.querySelectorAll('li'));
    if (items.length > 0) {
      return items.filter((li) => li.childElementCount > 0 && !li.querySelector('a'));
    }
    return Array.from(tray.querySelectorAll('[role="button"]')).filter(
      (tile) =>
        !tile.parentElement?.closest('[role="button"]') &&
        !tile.closest('a') &&
        !tile.querySelector('a') &&
        (tile.textContent ?? '').trim() !== ''
    );
  };

  // Two or more tiles means Instagram is showing other people's stories. A
  // single tile may only be the user's own "Your story", which doesn't help,
  // so that case is settled against the story list in load().
  const hasNativeStories = () => nativeTiles().length >= 2;

  const nativeShowsSomeoneElse = (list: StoryReel[]) => {
    const names = new Set(list.map((reel) => reel.username));
    return nativeTiles().some((li) => names.has((li.textContent ?? '').trim()));
  };

  const setRemembered = (needed: boolean) => {
    if (forced || remembered === needed) return;
    remembered = needed;
    options.remember(needed);
  };

  // ---- data ----
  const loadItems = (reel: StoryReel, upcoming: StoryReel[]) => {
    const cached = itemCache.get(reel.id);
    if (cached) return cached;
    // Fetch this person together with the next few, so moving on is instant
    const batch = [reel, ...upcoming.filter((r) => !itemCache.has(r.id))].slice(0, ITEM_BATCH);
    const request = fetchStoryItems(batch.map((r) => r.id));
    for (const r of batch) {
      const promise = request.then((map) => {
        const items = map.get(r.id) ?? [];
        loadedItems.set(r.id, items);
        return items;
      });
      promise.catch(() => itemCache.delete(r.id));
      itemCache.set(r.id, promise);
    }
    return itemCache.get(reel.id)!;
  };

  // The story a person's card would open on: the first unwatched one
  const coverFor = (reel: StoryReel) => {
    const items = loadedItems.get(reel.id);
    if (!items?.length) return null;
    return (items.find((item) => item.takenAt > reel.seen) ?? items[0]).image;
  };

  const markShown = (reel: StoryReel, item: StoryItem) => {
    if (item.takenAt <= reel.seen) return;
    reel.seen = item.takenAt;
    markStorySeen(reel, item).catch((error) => console.error('Error marking story seen:', error));
  };

  // ---- row ----
  const ensureStyle = () => {
    if (document.getElementById(ROW_STYLE_ID)) return;
    const r = `#${ROW_ID}`;
    const style = document.createElement('style');
    style.id = ROW_STYLE_ID;
    // Measured from Instagram's desktop tray: 90px tiles 104px apart, a 74px
    // picture in an 87px ring, 12px names. Its theme variables cover light
    // and dark mode.
    style.textContent =
      `${r} { position: relative; width: 100%; box-sizing: border-box; margin: 0 0 16px;` +
      ` font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }` +
      `${r} .gc-stories { display: flex; gap: 14px; overflow-x: auto; overflow-y: hidden;` +
      ` scroll-behavior: smooth; scrollbar-width: none; padding: 8px 9px; }` +
      `${r} .gc-stories::-webkit-scrollbar { display: none; }` +
      `${r} .gc-story { flex: 0 0 auto; width: 90px; height: 108px; box-sizing: border-box; display: flex;` +
      ` flex-direction: column; align-items: center; gap: 2px; padding: 0; margin: 0; border: 0; background: none;` +
      ` cursor: pointer; color: rgb(var(--ig-primary-text, 0, 0, 0)); font: inherit; }` +
      // Instagram's ring reaches 3px above the tile
      `${r} .gc-ring { width: 87px; height: 87px; flex: 0 0 auto; margin-top: -3px; box-sizing: border-box;` +
      ` padding: 3.5px; border-radius: 50%;` +
      ` background: linear-gradient(45deg, #ffd600 12%, #ff9f00 28%, #ff2d43 50%, #df00a9 72%, #d300c5 88%); }` +
      `${r} .gc-cf .gc-ring { background: rgb(28, 209, 79); }` +
      `${r} .gc-seen .gc-ring { background: rgb(var(--ig-separator, 219, 219, 219)); }` +
      `${r} .gc-ring img { display: block; width: 100%; height: 100%; box-sizing: border-box; border-radius: 50%;` +
      ` object-fit: cover; border: 3px solid rgb(var(--ig-primary-background, 255, 255, 255));` +
      ` background: rgb(var(--ig-secondary-background, 239, 239, 239)); }` +
      `${r} .gc-name { max-width: 90px; font-size: 12px; line-height: 16px; overflow: hidden;` +
      ` text-overflow: ellipsis; white-space: nowrap; }` +
      `${r} .gc-seen .gc-name { color: rgb(var(--ig-secondary-text, 115, 115, 115)); }` +
      `${r} .gc-arrow { position: absolute; top: 39px; width: 25px; height: 25px; display: flex; align-items: center;` +
      ` justify-content: center; border: 0; border-radius: 50%; padding: 0; cursor: pointer;` +
      ` background: rgba(255, 255, 255, 0.95); color: rgb(38, 38, 38); box-shadow: 0 0 5px rgba(0, 0, 0, 0.25); }` +
      `${r} .gc-arrow svg { display: block; }` +
      `${r} .gc-arrow[hidden] { display: none; }` +
      `${r} .gc-prev { left: 18px; }` +
      `${r} .gc-next { right: 18px; }` +
      (forced ? `[data-pagelet="story_tray"] { display: none !important; }` : '');
    (document.head || document.documentElement).appendChild(style);
  };

  const renderTiles = () => {
    const scroller = row?.querySelector('.gc-stories');
    if (!scroller) return;
    scroller.replaceChildren(
      ...reels.map((reel, index) => {
        const tile = document.createElement('button');
        tile.type = 'button';
        tile.className = isReelSeen(reel)
          ? 'gc-story gc-seen'
          : hasUnseenCloseFriends(reel)
            ? 'gc-story gc-cf'
            : 'gc-story';
        tile.dataset.index = String(index);
        tile.setAttribute('aria-label', `Story by ${reel.username}`);
        const ring = document.createElement('span');
        ring.className = 'gc-ring';
        const img = document.createElement('img');
        img.src = reel.avatar;
        img.alt = '';
        img.draggable = false;
        ring.appendChild(img);
        const name = document.createElement('span');
        name.className = 'gc-name';
        name.textContent = reel.username;
        tile.append(ring, name);
        return tile;
      })
    );
    updateArrows();
  };

  let updateArrows = () => {};

  const openAt = (index: number) => {
    // Like Instagram: starting from a new story plays only new stories,
    // starting from a watched one plays everyone in order
    const clicked = reels[index];
    const queue = isReelSeen(clicked) ? reels : reels.filter((r) => !isReelSeen(r));
    openStoryViewer({
      reels: queue,
      startIndex: queue.indexOf(clicked),
      loadItems,
      coverFor,
      onItemShown: markShown,
      // Rings turn grey for what was just watched
      onClose: renderTiles,
    });
  };

  const buildRow = () => {
    const element = document.createElement('div');
    element.id = ROW_ID;
    const scroller = document.createElement('div');
    scroller.className = 'gc-stories';
    scroller.setAttribute('role', 'list');
    scroller.addEventListener('click', (event) => {
      const tile = (event.target as Element | null)?.closest?.('.gc-story') as HTMLElement | null;
      if (!tile) return;
      event.preventDefault();
      event.stopPropagation();
      openAt(Number(tile.dataset.index));
    });

    const arrow = (className: string, glyph: string, direction: number) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `gc-arrow ${className}`;
      // Static markup: a chevron
      button.innerHTML = glyph;
      button.tabIndex = -1;
      button.setAttribute('aria-hidden', 'true');
      button.addEventListener('click', () =>
        scroller.scrollBy({ left: direction * scroller.clientWidth * 0.8 })
      );
      return button;
    };
    const chevron = (path: string) =>
      `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`;
    const prev = arrow('gc-prev', chevron('M15 5l-7 7 7 7'), -1);
    const next = arrow('gc-next', chevron('M9 5l7 7-7 7'), 1);
    updateArrows = () => {
      prev.hidden = scroller.scrollLeft <= 4;
      next.hidden = scroller.scrollLeft + scroller.clientWidth >= scroller.scrollWidth - 4;
    };
    scroller.addEventListener('scroll', () => updateArrows(), { passive: true });
    element.addEventListener('mouseenter', () => updateArrows());
    element.append(scroller, prev, next);
    return element;
  };

  // Where Instagram's tray sits: top of the feed column, above the posts
  const place = () => {
    if (!row || row.isConnected) return;

    // Instagram often keeps an empty tray slot; ours goes right beside it
    const slot = document.querySelector('main [data-pagelet="story_tray"]');
    if (slot?.parentElement) {
      slot.after(row);
      updateArrows();
      return;
    }

    const main = document.querySelector('main');
    const list = main?.querySelector('article')?.parentElement;
    if (!main || !list) return;
    // The feed column is a little wider than the posts; much wider is the
    // page. On narrow screens they are the same width, so stop at <main>.
    const limit = list.getBoundingClientRect().width * 1.6;
    let column: Element = list;
    while (
      column.parentElement &&
      column.parentElement !== main &&
      column.parentElement.getBoundingClientRect().width <= limit
    ) {
      column = column.parentElement;
    }
    let host: Element = column;
    while (host !== list && host.childElementCount === 1 && host.firstElementChild) {
      host = host.firstElementChild;
    }
    if (host === list) {
      list.parentElement?.insertBefore(row, list);
    } else {
      const before = Array.from(host.children).find((child) => child.contains(list));
      host.insertBefore(row, before ?? null);
    }
    updateArrows();
  };

  const detach = () => {
    if (row?.isConnected) row.remove();
  };

  const load = async () => {
    state = 'loading';
    try {
      reels = await fetchStoryTray();
    } catch (error) {
      console.error('Error loading stories:', error);
      state = 'empty';
      return;
    }
    // Unwatched first, otherwise Instagram's order (sort is stable)
    reels.sort((a, b) => Number(isReelSeen(a)) - Number(isReelSeen(b)));
    itemCache = new Map();
    loadedItems = new Map();
    if (reels.length === 0) {
      state = 'empty';
      return;
    }
    // A lone tile in Instagram's tray that belongs to someone on the list is
    // a real story, so Instagram's tray is fine as it is
    if (nativeShowsSomeoneElse(reels)) {
      state = 'native';
      detach();
      setRemembered(false);
      return;
    }
    ensureStyle();
    row ??= buildRow();
    renderTiles();
    state = 'shown';
    setRemembered(true);
    sync();
  };

  // Cheap; runs on every DOM change
  const sync = () => {
    if (!options.isEnabled() || !isFollowingFeed()) {
      detach();
      // Reload the list next time the feed is shown
      if (state === 'shown' || state === 'empty' || state === 'native') state = 'idle';
      return;
    }
    if (state === 'native') return;
    if (hasNativeStories()) {
      detach();
      setRemembered(false);
      return;
    }
    if (state === 'shown') {
      place();
      return;
    }
    if (state !== 'idle') return;
    // Wait for posts, so a slow page isn't mistaken for a missing tray
    if (!document.querySelector('main article')) return;
    if (remembered || forced) {
      load();
      return;
    }
    state = 'waiting';
    ctx.setTimeout(() => {
      state = 'idle';
      if (options.isEnabled() && isFollowingFeed() && !hasNativeStories()) load();
    }, NATIVE_TRAY_GRACE_MS);
  };

  return { sync };
};
