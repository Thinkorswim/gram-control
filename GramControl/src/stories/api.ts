// Instagram's own web API, called with the user's session the same way
// instagram.com does. Nothing here navigates or touches Instagram's UI.

// Public app id of Instagram's web client; the API rejects some calls without it
const WEB_APP_ID = '936619743392459';

// Instagram's web client loads story media and marks stories seen through
// GraphQL "persisted queries", named by these ids. Instagram changes them now
// and then when it updates its site; when a call starts failing, open a story
// on instagram.com with the network panel open and copy the new doc_id from
// the /api/graphql request with the matching fb_api_req_friendly_name.
const STORY_MEDIA_QUERY = {
  name: 'PolarisStoriesV3ReelPageGalleryQuery',
  docId: '30276333305287704',
};
const STORY_SEEN_MUTATION = {
  name: 'PolarisStoriesV3SeenMutation',
  docId: '26234228992942885',
};
const STORY_LIKE_MUTATION = {
  name: 'usePolarisStoriesV4LikeMutationLikeMutation',
  docId: '26938887309082050',
};
const STORY_UNLIKE_MUTATION = {
  name: 'usePolarisStoriesV4LikeMutationUnlikeMutation',
  docId: '26510485515280697',
};
// Replies and emoji reactions both arrive in the person's messages
const STORY_REPLY_MUTATION = {
  name: 'IGDirectStoryShareReplyMutation',
  docId: '29327482173525974',
};

export type StoryReel = {
  id: string;
  ownerId: string;
  username: string;
  avatar: string;
  latest: number;
  // taken_at of the newest close friends item (0 if none)
  latestCloseFriends: number;
  // taken_at of the newest item already watched (0 if none)
  seen: number;
};

export type StoryItem = {
  id: string;
  takenAt: number;
  image: string;
  video: string | null;
  // seconds; images use the viewer's default
  duration: number;
  closeFriends: boolean;
  liked: boolean;
  // false when the person turned off replies
  canReply: boolean;
};

export const isReelSeen = (reel: StoryReel) => reel.seen > 0 && reel.seen >= reel.latest;

// Instagram rings a person in green while a close friends story is unwatched
export const hasUnseenCloseFriends = (reel: StoryReel) =>
  reel.latestCloseFriends > reel.seen;

// Firefox content scripts have a page-context fetch; requests from it look
// exactly like the page's own (origin, referer, cookies).
const pageFetch: typeof fetch = (() => {
  const content = (globalThis as { content?: { fetch?: typeof fetch } }).content;
  return typeof content?.fetch === 'function' ? content.fetch.bind(content) : fetch.bind(globalThis);
})();

const csrfToken = () => document.cookie.match(/(?:^|;\s*)csrftoken=([^;]+)/)?.[1] ?? '';

// Instagram's request token for GraphQL, which it embeds in every page
let dtsgToken: string | null = null;
const findDtsgToken = () => {
  if (dtsgToken) return dtsgToken;
  for (const script of Array.from(document.scripts)) {
    const match = script.textContent?.match(/"DTSGInitialData",\[\],\{"token":"([^"]+)"/);
    if (match) return (dtsgToken = match[1]);
  }
  throw new Error('Instagram request token not found');
};

const request = async (path: string, init: RequestInit = {}) => {
  const response = await pageFetch(new URL(path, location.origin).toString(), {
    credentials: 'include',
    ...init,
    headers: {
      'X-IG-App-ID': WEB_APP_ID,
      'X-Requested-With': 'XMLHttpRequest',
      ...(init.headers as Record<string, string> | undefined),
    },
  });
  if (!response.ok) throw new Error(`${path} failed: ${response.status}`);
  return response.json();
};

const graphql = async (
  query: { name: string; docId: string },
  variables: Record<string, unknown>
) => {
  const body = new URLSearchParams({
    fb_dtsg: findDtsgToken(),
    fb_api_req_friendly_name: query.name,
    variables: JSON.stringify(variables),
    doc_id: query.docId,
  });
  // A rejected request comes back as an HTML page, which response.json() refuses
  const data = await request('/api/graphql', {
    method: 'POST',
    body,
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'X-CSRFToken': csrfToken(),
    },
  }).catch((error) => {
    throw new Error(`${query.name} failed: ${error instanceof Error ? error.message : error}`);
  });
  if (data?.errors?.length) {
    throw new Error(`${query.name} failed: ${JSON.stringify(data.errors).slice(0, 200)}`);
  }
  return data?.data;
};

// The people with stories up, in Instagram's order
export const fetchStoryTray = async (): Promise<StoryReel[]> => {
  const data = await request('/api/v1/feed/reels_tray/');
  const reels: StoryReel[] = [];
  for (const item of Array.isArray(data?.tray) ? data.tray : []) {
    const user = item?.user;
    if (item?.reel_type !== 'user_reel' || item.muted) continue;
    if (typeof user?.username !== 'string' || typeof user?.profile_pic_url !== 'string') continue;
    reels.push({
      id: String(item.id),
      ownerId: String(user.pk ?? user.pk_id ?? item.id),
      username: user.username,
      avatar: user.profile_pic_url,
      latest: Number(item.latest_reel_media) || 0,
      latestCloseFriends: item.has_besties_media ? Number(item.latest_besties_reel_media) || 0 : 0,
      seen: Number(item.seen) || 0,
    });
  }
  return reels;
};

type Candidate = { url?: string; width?: number; height?: number };

// Largest full-frame picture no wider than 1080px. The list also holds square
// crops (for thumbnails), so take the portrait ones when there are any.
const pickImage = (candidates: unknown): string | null => {
  if (!Array.isArray(candidates)) return null;
  let usable = (candidates as Candidate[]).filter((c) => typeof c?.url === 'string');
  const portrait = usable.filter((c) => (c.height ?? 0) > (c.width ?? 0));
  if (portrait.length) usable = portrait;
  if (usable.length === 0) return null;
  usable.sort((a, b) => (b.width ?? 0) - (a.width ?? 0));
  return (usable.find((c) => (c.width ?? 0) <= 1080) ?? usable[0]).url!;
};

// Instagram lists the best video first
const pickVideo = (versions: unknown): string | null => {
  if (!Array.isArray(versions)) return null;
  const first = (versions as Candidate[]).find((v) => typeof v?.url === 'string');
  return first?.url ?? null;
};

const toStoryItem = (raw: any): StoryItem | null => {
  const image = pickImage(raw?.image_versions2?.candidates);
  if (!image) return null;
  const video = raw?.media_type === 2 ? pickVideo(raw?.video_versions) : null;
  return {
    id: String(raw.pk ?? String(raw.id).split('_')[0]),
    takenAt: Number(raw.taken_at) || 0,
    image,
    video,
    duration: Number(raw.video_duration) || 0,
    closeFriends: raw.audience === 'besties',
    liked: raw.has_liked === true,
    canReply: raw.can_reply !== false,
  };
};

// Story photos and videos for up to a handful of people at once
export const fetchStoryItems = async (reelIds: string[]): Promise<Map<string, StoryItem[]>> => {
  const data = await graphql(STORY_MEDIA_QUERY, {
    initial_reel_id: reelIds[0],
    reel_ids: reelIds,
    first: reelIds.length,
    // Without this flag the query answers with empty reels
    __relay_internal__pv__PolarisCommunityNoteStoriesLabelEnabledrelayprovider: true,
  });

  const edges = data?.xdt_api__v1__feed__reels_media__connection?.edges;
  if (!Array.isArray(edges)) throw new Error(`${STORY_MEDIA_QUERY.name}: unexpected response`);
  const result = new Map<string, StoryItem[]>();
  for (const edge of edges) {
    const reel = edge?.node;
    const items = (Array.isArray(reel?.items) ? reel.items : [])
      .map(toStoryItem)
      .filter((item: StoryItem | null): item is StoryItem => item !== null)
      .sort((a: StoryItem, b: StoryItem) => a.takenAt - b.takenAt);
    result.set(String(reel?.id), items);
  }
  return result;
};

// Tell Instagram a story was watched, as its own viewer does, so the person
// sees the view and the ring turns grey everywhere.
export const markStorySeen = async (reel: StoryReel, item: StoryItem) => {
  await graphql(STORY_SEEN_MUTATION, {
    reelId: reel.id,
    reelMediaId: item.id,
    reelMediaOwnerId: reel.ownerId,
    reelMediaTakenAt: item.takenAt,
    viewSeenAt: Math.floor(Date.now() / 1000),
  });
};

export const setStoryLiked = async (item: StoryItem, liked: boolean) => {
  await graphql(liked ? STORY_LIKE_MUTATION : STORY_UNLIKE_MUTATION, {
    input: { media_id: item.id },
  });
};

// Instagram's message id: the time in ms followed by 22 random bits, kept to
// 63 bits and written in decimal
const offlineThreadingId = () => {
  const random = BigInt(Math.floor(Math.random() * 0x400000));
  const id = ((BigInt(Date.now()) << 22n) | random) & ((1n << 63n) - 1n);
  return id.toString();
};

// Send a text reply or an emoji reaction to a story, as Instagram's viewer does
export const replyToStory = async (
  reel: StoryReel,
  item: StoryItem,
  reply: { text: string } | { emoji: string }
) => {
  const threadingId = offlineThreadingId();
  await graphql(STORY_REPLY_MUTATION, {
    data: {
      is_shh_mode: false,
      media_id: item.id,
      reaction_emoji: 'emoji' in reply ? reply.emoji : null,
      reel_id: reel.id,
      sampled: false,
      share_client_context: threadingId,
      text: 'text' in reply ? { sensitive_string_value: reply.text } : null,
    },
    send_data: {
      forwarded_from_thread_id: null,
      is_forwarded_from_own_message: null,
      offline_threading_id: threadingId,
      recipient_users: JSON.stringify([reel.ownerId]),
      thread_id: null,
    },
  });
};
