// Stops reels on the home feed from opening Instagram's full-screen viewer,
// which scrolls on to endless other reels.
//
// Deliberately structural (an <article> holding a <video>): Instagram's class
// names churn, and the viewer's URL doesn't matter if it never opens.

const POST_LINK = /^\/(?:[\w.]+\/)?(?:p|reels?)\/([\w-]+)\/?$/;

const contains = (rect: DOMRect, x: number, y: number) =>
  x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;

export const blockFeedReelClicks = (isEnabled: () => boolean): (() => void) => {
  const onClick = (event: MouseEvent) => {
    if (!isEnabled() || location.pathname !== '/') return;
    // New tab or window: that loads the reel's URL, which is handled on its own
    if (event.metaKey || event.ctrlKey || event.shiftKey) return;
    if (!(event.target instanceof Element)) return;

    const post = event.target.closest('article');
    if (!post) return;
    const videos = Array.from(post.querySelectorAll('video'));
    if (videos.length === 0) return;

    const block = () => {
      event.preventDefault();
      event.stopImmediatePropagation();
    };

    const video = videos
      .map((el) => el.getBoundingClientRect())
      .find((rect) => contains(rect, event.clientX, event.clientY));
    const control = event.target.closest('a[href], button, [role="button"]');

    // The username, timestamp, mute and arrows sit on top of the video and must
    // keep working. The link that opens the viewer is a control too, but it
    // spans the whole video.
    if (video) {
      const size = control && post.contains(control) && control.getBoundingClientRect();
      if (!size || size.width * size.height >= (video.width * video.height) / 4) {
        block();
        return;
      }
    }

    // The timestamp or "View all comments": load the reel's own page instead of
    // letting Instagram route to the viewer
    const id =
      control instanceof HTMLAnchorElement &&
      new URL(control.href, location.href).pathname.match(POST_LINK)?.[1];
    if (id) {
      block();
      location.assign(`/p/${id}/`);
    }
  };

  // Capture on window runs before any of Instagram's own handlers
  window.addEventListener('click', onClick, true);
  return () => window.removeEventListener('click', onClick, true);
};
