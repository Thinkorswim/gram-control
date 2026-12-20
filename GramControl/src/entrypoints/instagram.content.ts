import { Settings } from './models/Settings';
import { translations, selectors, matchesTranslation } from '../translations/instagram';
import { createStoryRow } from '../stories';
import { blockFeedReelClicks } from '../lib/feed-reels';

export default defineContentScript({
  matches: ['*://*.instagram.com/*'],
  runAt: 'document_start',
  main(ctx) {
    let settings: Settings | null = null;
    let observers: MutationObserver[] = [];
    let processedHomeLinks = new Set<Element>();
    let commentObserverActive = false;
    let homeLinksObserverActive = false;
    const STORY_TRAY_HIDE_STYLE_ID = 'gram-control-hide-story-tray-suggestions';
    const EXPLORE_HIDDEN_ATTR = 'data-gram-control-hidden';
    const SEARCH_COLLAPSED_ATTR = 'data-gram-control-collapsed';
    // storage.local: the Following feed had no story tray last time
    const STORY_ROW_NEEDED_KEY = 'storyRowNeeded';
    // storage.local, testing aid: hide Instagram's tray and always show ours
    const STORY_ROW_FORCE_KEY = 'forceStoryRow';
    let storyRow: ReturnType<typeof createStoryRow> | null = null;
    const syncStoryRow = () => storyRow?.sync();

    // The endless Reels feed lives at /reels/ and /reels/<id>/. Longer paths such
    // as /reels/audio/<id>/ are ordinary grids.
    const reelsFeedMatch = () => location.pathname.match(/^\/reels(?:\/([\w-]+))?\/?$/);
    // sessionStorage: the last reel we took out of the feed, to detect a loop
    const REEL_REDIRECT_KEY = 'gramControlReelRedirect';
    // Instagram swaps /reels/ for /reels/<id>/ as soon as the feed renders, which
    // can happen before our settings arrive, so note the landing page right away
    let landedOnReelsFeed = location.pathname.replace(/\/+$/, '') === '/reels';
    // The feed URL we are already navigating away from
    let leavingReelsUrl: string | null = null;

    // Load settings by requesting from the background script
    const loadCurrentSettings = async (): Promise<Settings> => {
      try {
        const response = await browser.runtime.sendMessage({ 
          type: "LOAD_SETTINGS" 
        });
        
        if (response.success) {
          return response.data.settings;
        } else {
          throw new Error(response.error || 'Failed to load settings');
        }
      } catch (error) {
        console.error('Error loading settings in content script:', error);
        return new Settings();
      }
    };

    
    const removeExplorePageLink = () => {
      if (!settings?.explorePageDisabled) return;

      // Single query for all language variations (much more efficient)
      const exploreSvg = document.querySelector(selectors.explore);
      if (exploreSvg) {
        let currentElement = exploreSvg.parentElement;
        let divCount = 0;

        // Traverse up the DOM tree to find the 6th div parent to remove the Explore page link
        while (currentElement && divCount < 6) {
          if (currentElement.tagName.toLowerCase() === 'div') {
            divCount++;
            if (divCount === 6) {
              currentElement.remove();
              return;
            }
          }
          currentElement = currentElement.parentElement;
        }
      }
    };

    // Instagram's Search nav button now navigates to /explore/ instead of opening
    // a drawer, so the landing page has to be handled separately from the nav link.
    // Only the bare landing page counts: /explore/search/keyword/?q=… and
    // /explore/tags/… are deliberate searches and stay untouched.
    const isExploreLanding = () => location.pathname.replace(/\/+$/, '') === '/explore';

    // Tracks whether there is anything to undo, so the common case (every other
    // page, every observer tick) costs one boolean instead of two DOM queries
    let exploreGridHidden = false;

    const restoreExploreGrid = () => {
      if (!exploreGridHidden) return;
      exploreGridHidden = false;
      document
        .querySelectorAll<HTMLElement>(`[${EXPLORE_HIDDEN_ATTR}="explore"]`)
        .forEach((el) => {
          el.style.removeProperty('display');
          el.removeAttribute(EXPLORE_HIDDEN_ATTR);
        });
      document
        .querySelectorAll<HTMLElement>(`[${SEARCH_COLLAPSED_ATTR}]`)
        .forEach((el) => {
          el.style.removeProperty('min-height');
          el.style.removeProperty('height');
          el.removeAttribute(SEARCH_COLLAPSED_ATTR);
        });
    };

    // The search panel reserves roughly 570px for results that only render once
    // you type. With the grid below it gone that reads as a void, so relax the
    // height floor and let it size to its content — results still expand it.
    const collapseSearchGap = (searchBranch: HTMLElement, searchInput: HTMLElement) => {
      const stopAt = searchBranch.parentElement;
      // Bottom-up: collapsing an inner container shrinks the ones above it, so
      // by the time they are measured their slack has already gone
      let node = searchInput.parentElement;
      while (node && node !== stopAt) {
        if (!node.getAttribute(SEARCH_COLLAPSED_ATTR)) {
          const lastChild = node.lastElementChild;
          const slack = lastChild
            ? node.getBoundingClientRect().height - lastChild.getBoundingClientRect().height
            : 0;
          if (slack > 24) {
            node.setAttribute(SEARCH_COLLAPSED_ATTR, 'search');
            node.style.setProperty('min-height', '0', 'important');
            node.style.setProperty('height', 'auto', 'important');
          }
        }
        node = node.parentElement;
      }
    };

    const hideExploreElement = (el: HTMLElement) => {
      if (el.getAttribute(EXPLORE_HIDDEN_ATTR)) return false;
      el.setAttribute(EXPLORE_HIDDEN_ATTR, 'explore');
      el.style.setProperty('display', 'none', 'important');
      exploreGridHidden = true;
      return true;
    };

    // Hide the recommendation grid on /explore/ while leaving the search bar usable
    const hideExploreGrid = () => {
      if (!settings?.explorePageDisabled || !isExploreLanding()) {
        restoreExploreGrid();
        return;
      }

      const main = document.querySelector('main');
      if (!main) return;

      const gridLink = main.querySelector('a[href*="/p/"], a[href*="/reel/"]');
      if (!gridLink) return; // grid hasn't rendered yet; the observer will re-fire

      // Resolve the search branch: the ancestor of the input whose own parent
      // also holds the grid. Structural on purpose — Instagram's class names
      // churn between releases.
      const searchInput = main.querySelector('input');
      let searchBranch: HTMLElement | null = null;
      if (searchInput) {
        let node: HTMLElement = searchInput;
        while (node.parentElement && !node.parentElement.contains(gridLink)) {
          node = node.parentElement;
        }
        // Guard against a layout where the grid lives inside the search branch
        if (node.parentElement && !node.contains(gridLink)) searchBranch = node;
      }

      if (searchBranch) {
        // Everything after the search branch is recommendation chrome: the
        // "For you / Not personalized" tab strip and the grid itself.
        for (
          let sibling = searchBranch.nextElementSibling;
          sibling;
          sibling = sibling.nextElementSibling
        ) {
          hideExploreElement(sibling as HTMLElement);
        }

        if (exploreGridHidden && searchInput) collapseSearchGap(searchBranch, searchInput);
        return;
      }

      // Fallback: no search input inside <main> — it may live in the nav — so
      // walk up from the grid to the outermost container that still excludes it.
      let node = gridLink as HTMLElement;
      while (node.parentElement && node.parentElement !== main) {
        node = node.parentElement;
      }
      hideExploreElement(node);
    };

    // If Instagram sends the single page straight back to the feed, give up after
    // a few tries rather than reloading forever
    const isReelRedirectLoop = (id: string) => {
      let last: { id?: string; at?: number; count?: number } = {};
      try {
        last = JSON.parse(sessionStorage.getItem(REEL_REDIRECT_KEY) || '{}') ?? {};
      } catch {
        // Unreadable entry; start over
      }
      const recent = last.id === id && Date.now() - (last.at ?? 0) < 10000;
      const count = recent ? (last.count ?? 0) + 1 : 1;
      if (count > 3) return true;
      try {
        sessionStorage.setItem(REEL_REDIRECT_KEY, JSON.stringify({ id, at: Date.now(), count }));
      } catch {
        return true; // Can't detect a loop, so don't risk one
      }
      return false;
    };

    // Swap the endless feed for the single page of the reel that was opened.
    // The bare feed has no chosen reel, so it goes to the home page.
    const leaveReelsFeed = () => {
      const match = reelsFeedMatch();
      if (!match) {
        landedOnReelsFeed = false;
        leavingReelsUrl = null;
        return;
      }
      // Navigating again would restart the pending navigation
      if (!settings?.reelsFeedDisabled || leavingReelsUrl) return;
      leavingReelsUrl = location.href;

      const id = match[1];
      if (!id || landedOnReelsFeed) {
        location.replace(settings.recommendationsDisabled ? '/?variant=following' : '/');
      } else if (!isReelRedirectLoop(id)) {
        // Not /reel/<id>/: signed in, Instagram redirects that back to the feed
        location.replace(`/p/${id}/`);
      }
    };

    const removeReelsPageLink = () => {
      // Without the feed the link has nowhere to go
      if (!settings?.reelsPageDisabled && !settings?.reelsFeedDisabled) return;

      // Single query for all language variations (much more efficient)
      const reelsSvg = document.querySelector(selectors.reels);
      if (reelsSvg) {
        let currentElement = reelsSvg.parentElement;
        let divCount = 0;

        // Traverse up the DOM tree to find the 6th div parent
        while (currentElement && divCount < 6) {
          if (currentElement.tagName.toLowerCase() === 'div') {
            divCount++;
            if (divCount === 6) {
              currentElement.remove();
              return;
            }
          }
          currentElement = currentElement.parentElement;
        }
      }
    };

    const removeSuggestedForYouOnMainPage = () => {
      if (!settings?.suggestedFriendsDisabled) return;

      // Find all span elements
      const allSpans = document.querySelectorAll('span');
      
      // Find the first span that contains "Suggested for you" text in any language
      const targetSpan = Array.from(allSpans).find(span => 
        matchesTranslation(span.textContent, translations.suggestedForYou)
      );
      
      if (targetSpan) {
        // Get the third parent element
        let currentElement = targetSpan.parentElement;
        let parentCount = 0;
        
        while (currentElement && parentCount < 3) {
          currentElement = currentElement.parentElement;
          parentCount++;
        }
        
        // Remove the third parent if found
        if (currentElement) {
          console.log('Removing third parent of "Suggested for you" span');
          currentElement.remove();
        }
      }
    };

    // Hide suggested-friend tiles in the story tray via CSS
    const applyStoryTraySuggestionStyle = () => {
      const existing = document.getElementById(STORY_TRAY_HIDE_STYLE_ID);
      if (!settings?.suggestedFriendsDisabled) {
        existing?.remove();
        return;
      }
      if (existing) return;
      const style = document.createElement('style');
      style.id = STORY_TRAY_HIDE_STYLE_ID;
      style.textContent =
        '[data-pagelet="story_tray"] li:has(a),' +
        '[data-pagelet="story_tray"] li:has(a) ~ li,' +
        '[data-pagelet="story_tray"] li:empty' +
        ' { display: none !important; }';
      (document.head || document.documentElement).appendChild(style);
    };

    // Remove the entire story tray from the main feed (waits for it to load)
    const hideMainPageStories = () => {
      if (!settings?.hideStoriesOnMainPage) return;

      const removeStoryTray = () => {
        document
          .querySelectorAll('[data-pagelet="story_tray"]')
          .forEach((el) => el.remove());
      };

      // Try immediately first
      removeStoryTray();

      // The story tray loads asynchronously and re-renders, so keep watching
      const contentObserver = new MutationObserver(() => {
        removeStoryTray();
      });
      observers.push(contentObserver);

      contentObserver.observe(document.body || document.documentElement, {
        childList: true,
        subtree: true
      });

      // Stop watching after the feed has settled
      setTimeout(() => {
        contentObserver.disconnect();
        const index = observers.indexOf(contentObserver);
        if (index > -1) observers.splice(index, 1);
      }, 10000); // 10 second max wait
    };

    const removeSuggestedForYouOnProfilePage = () => {
      if (!settings?.suggestedFriendsDisabled) return;

      // Find all h4 elements
      const allH4s = document.querySelectorAll('h4');
      
      // Find the first h4 that contains "Suggested for you" text in any language
      const targetH4 = Array.from(allH4s).find(h4 => 
        matchesTranslation(h4.textContent, translations.suggestedForYou)
      );
      
      if (targetH4) {
        // Get the third parent element
        let currentElement = targetH4.parentElement;
        let parentCount = 0;
        
        while (currentElement && parentCount < 2) {
          currentElement = currentElement.parentElement;
          parentCount++;
        }
        
        // Remove the third parent if found
        if (currentElement) {
          console.log('Removing third parent of "Suggested for you" h4');
          currentElement.remove();
        }
      }
    };

    const removePopupComments = () => {
      if (!settings?.commentsDisabled) return;

      const targetUls = document.querySelectorAll('ul._a9ym');
      if (targetUls.length > 0) {
        // Only process the first detected comment element
        const firstUl = targetUls[0];
        try {
          if (firstUl.parentNode) {
            // Remove the additional comments drop down
            let parent = firstUl as Element | null;
            for (let i = 0; i < 5 && parent; i++) {
              parent = parent.parentElement;
            }
            if (parent && parent.children.length >= 2) {
              parent.children[1].remove();
            }

            // Remove all comments
            let targetElement: Element | null = firstUl;
            for (let i = 0; i < 3 && targetElement; i++) {
              targetElement = targetElement.parentElement;
            }
            if (targetElement && targetElement.parentNode) {
              targetElement.remove();
            }
          }
        } catch (error) {
          console.log('Error removing popup comments:', error);
        }
      }
    };

    const removeCommentIcon = () => {
      if (!settings?.commentsDisabled) return;

      const titleElements = document.querySelectorAll('title');
      titleElements.forEach(title => {
        // Check if title matches any translation for "Comment"
        if (matchesTranslation(title.textContent, translations.comment)) {
          try {
            // Remove the third-level parent of the Comment title
            let targetElement = title.parentElement?.parentElement?.parentElement?.parentElement;
            if (targetElement) {
              // Get the next sibling span before removing the target element
              const nextSpan = targetElement.nextElementSibling;
              targetElement.remove();
              
              // Remove the next span if it exists
              if (nextSpan && nextSpan.tagName.toLowerCase() === 'span') {
                nextSpan.remove();
              }
            }
          } catch (error) {
            console.log('Error removing comment icon:', error);
          }
        }
      });
    };

    const waitForCommentIconsAndRemove = () => {
      if (!settings?.commentsDisabled) return;
      if (commentObserverActive) return; // Prevent duplicate observers

      // Only run on Instagram root page
      if (window.location.pathname !== '/' && window.location.pathname !== '') return;

      const checkForCommentIcons = () => {
        // Double-check we're still on root page
        if (window.location.pathname !== '/' && window.location.pathname !== '') return false;

        const titleElements = document.querySelectorAll('title');
        const commentTitles = Array.from(titleElements).filter(title =>
          matchesTranslation(title.textContent, translations.comment)
        );

        if (commentTitles.some(title => title.parentElement?.parentElement?.parentElement)) {
          removeCommentIcon();
          return true;
        }
        return false;
      };

      // Try immediately first
      checkForCommentIcons();

      // Keep observer running continuously for infinite scroll, but only on root page
      commentObserverActive = true;
      const commentObserver = new MutationObserver((mutations) => {
        checkForCommentIcons();
      });
      observers.push(commentObserver);

      commentObserver.observe(document.body || document.documentElement, {
        childList: true,
        subtree: true
      });
    };

    // Remove comments on directly linked post pages
    const removeStaticComments = () => {
      if (!settings?.commentsDisabled) return;

      const targetDivs = document.querySelectorAll('div.x78zum5.xdt5ytf.x1iyjqo2');
      if (targetDivs.length > 0) {
        targetDivs.forEach(div => {
          const classList = Array.from(div.classList);
          const expectedClasses = ['x78zum5', 'xdt5ytf', 'x1iyjqo2'];

          if (classList.length === expectedClasses.length &&
            expectedClasses.every(cls => classList.includes(cls))) {
            try {
              div.remove();
            } catch (error) {
              console.log('Error removing static comments div:', error);
            }
          }
        });
      }
    };

    const waitForPopupCommentsAndRemove = () => {
      if (!settings?.commentsDisabled) return;

      const checkForPopupComments = () => {
        const targetUls = document.querySelectorAll('ul._a9ym');
        if (targetUls.length > 0) {
          removePopupComments();
          return true;
        }
        return false;
      };

      // Try immediately first
      if (checkForPopupComments()) {
        return;
      }

      // If not found, use MutationObserver to wait for the popup comments to appear
      const popupObserver = new MutationObserver((mutations) => {
        if (checkForPopupComments()) {
          popupObserver.disconnect();
          // Remove from observers array when disconnected
          const index = observers.indexOf(popupObserver);
          if (index > -1) observers.splice(index, 1);
        }
      });
      observers.push(popupObserver);

      popupObserver.observe(document.body || document.documentElement, {
        childList: true,
        subtree: true
      });

      // Fallback timeout in case content never loads
      setTimeout(() => {
        popupObserver.disconnect();
        const index = observers.indexOf(popupObserver);
        if (index > -1) observers.splice(index, 1);
      }, 10000); // 10 second max wait
    };

    const waitForSuggestedFriendsAndRemove = () => {
      if (!settings?.suggestedFriendsDisabled) return;

      const checkForContent = () => {
        // Look for h4 elements with "Suggested for you" text in any language
        const allH4s = document.querySelectorAll('h4');
        const targetH4 = Array.from(allH4s).find(h4 => 
          matchesTranslation(h4.textContent, translations.suggestedForYou)
        );
        
        if (targetH4) {
          removeSuggestedForYouOnProfilePage();
          return true;
        }
        return false;
      };

      // Try immediately first
      if (checkForContent()) {
        return;
      }

      // If not found, use MutationObserver to wait for the content to appear
      const contentObserver = new MutationObserver((mutations) => {
        if (checkForContent()) {
          contentObserver.disconnect();
          // Remove from observers array when disconnected
          const index = observers.indexOf(contentObserver);
          if (index > -1) observers.splice(index, 1);
        }
      });
      observers.push(contentObserver);

      contentObserver.observe(document.body || document.documentElement, {
        childList: true,
        subtree: true
      });

      // Fallback timeout in case content never loads
      setTimeout(() => {
        contentObserver.disconnect();
        const index = observers.indexOf(contentObserver);
        if (index > -1) observers.splice(index, 1);
      }, 10000); // 10 second max wait
    };

    const redirectHomeLinks = () => {
      if (!settings?.recommendationsDisabled) return;

      // Find all anchor elements with href="/" and make the link to "/?variant=following"
      document.querySelectorAll('a[href="/"]')?.forEach(e => {
        // Skip if already processed
        if (processedHomeLinks.has(e)) return;
        processedHomeLinks.add(e);

        try {
          e.setAttribute("href", "/?variant=following");
          e.addEventListener("click", function (ev) {
            ev.preventDefault();
            ev.stopImmediatePropagation(); // blocks all existing click listeners
            if (window.location.href !== "https://www.instagram.com/?variant=following") {
              window.location.href = "https://www.instagram.com/?variant=following";
            }
          }, { once: false, passive: false });
        } catch (error) {
          console.log('Error redirecting home link:', error);
        }
      });
    };

    const waitForHomeLinksAndRedirect = () => {
      if (!settings?.recommendationsDisabled) return;
      if (homeLinksObserverActive) return; // Prevent duplicate observers

      const checkForHomeLinks = () => {
        const homeLinks = document.querySelectorAll('a[href="/"]');
        if (homeLinks.length > 0) {
          redirectHomeLinks();
          return true;
        }
        return false;
      };

      // Try immediately first
      checkForHomeLinks();

      // Keep observer running continuously for dynamically loaded content
      homeLinksObserverActive = true;
      const linkObserver = new MutationObserver((mutations) => {
        checkForHomeLinks();
      });
      observers.push(linkObserver);

      linkObserver.observe(document.body || document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['href']
      });
    };

    // Wait for DOM to be ready and then check for the element
    const initializeRemoval = async () => {
      // Load settings first
      settings = await loadCurrentSettings();
      leaveReelsFeed();

      // Our own story row for Following feeds that come without one
      let storyFlags: Record<string, unknown> = {};
      try {
        storyFlags = await browser.storage.local.get([STORY_ROW_NEEDED_KEY, STORY_ROW_FORCE_KEY]);
      } catch (error) {
        console.error('Error loading story row state:', error);
      }
      storyRow = createStoryRow({
        ctx,
        isEnabled: () => !!settings?.recommendationsDisabled && !settings.hideStoriesOnMainPage,
        remembered: storyFlags[STORY_ROW_NEEDED_KEY] === true,
        forced: storyFlags[STORY_ROW_FORCE_KEY] === true,
        remember: (needed) => {
          const op = needed
            ? browser.storage.local.set({ [STORY_ROW_NEEDED_KEY]: true })
            : browser.storage.local.remove(STORY_ROW_NEEDED_KEY);
          op.catch((error) => console.error('Error saving story row state:', error));
        },
      });

      const interceptNavigation = () => {
        const redirectIfNeeded = () => {
          if (!settings?.recommendationsDisabled) return;
          if (location.hostname === "l.instagram.com") return;
          
          if (location.pathname === "/" || location.pathname === "") {
            if (!location.search.includes("variant=following")) {
              location.replace("/?variant=following");
            }
          }
        };

        redirectIfNeeded();
        
        const origPush = history.pushState;
        history.pushState = function (...args) {
          origPush.apply(this, args as any);
          redirectIfNeeded();
        };

        const origReplace = history.replaceState;
        history.replaceState = function (...args) {
          origReplace.apply(this, args as any);
          redirectIfNeeded();
        };

        // Back/forward buttons
        window.addEventListener("popstate", redirectIfNeeded);
      };

      // 3. Run the interceptor after loading settings
      interceptNavigation();

      const removeElements = () => {
        removeExplorePageLink();
        hideExploreGrid();
        removeReelsPageLink();
        removeSuggestedForYouOnMainPage();
        applyStoryTraySuggestionStyle();
        hideMainPageStories();
        syncStoryRow();
        waitForSuggestedFriendsAndRemove();
        removeStaticComments();
        waitForCommentIconsAndRemove();
        waitForHomeLinksAndRedirect();
      };

      // Run removal on initial load
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', removeElements);
      } else {
        removeElements();
      }

      // Listen for URL changes (for single-page app navigation)
      let currentUrl = location.href;
      const urlChangeObserver = new MutationObserver(() => {
        syncStoryRow();
        leaveReelsFeed();
        if (location.href !== currentUrl) {
          currentUrl = location.href;
          waitForPopupCommentsAndRemove();
          // Covers both arriving at and leaving /explore/ via SPA navigation
          hideExploreGrid();
        }
      });
      observers.push(urlChangeObserver);

      urlChangeObserver.observe(document.body || document.documentElement, {
        childList: true,
        subtree: true
      });

      // Also set up a mutation observer to catch dynamically added elements
      const observer = new MutationObserver((mutations) => {
        for (const mutation of mutations) {
          if (mutation.type === 'childList') {
            for (const node of mutation.addedNodes) {
              if (node.nodeType === Node.ELEMENT_NODE) {
                const element = node as Element;
                // Check if the added node contains our target elements (using pre-built selectors)
                const hasExplore = settings?.explorePageDisabled && element.querySelector?.(selectors.explore);
                const hasReels = (settings?.reelsPageDisabled || settings?.reelsFeedDisabled) && element.querySelector?.(selectors.reels);
                
                if (hasExplore ||
                  hasReels ||
                  (settings?.explorePageDisabled && isExploreLanding() &&
                    element.querySelector?.('a[href*="/p/"], a[href*="/reel/"]')) ||
                  (settings?.recommendationsDisabled && element.querySelector?.('div.x1dr59a3.x13vifvy.x7vhb2i.x6bx242')) ||
                  (settings?.recommendationsDisabled && element.classList?.contains('x1dr59a3') && element.classList?.contains('x13vifvy')) ||
                  (settings?.suggestedFriendsDisabled && element.querySelector?.('header.xrvj5dj.xl463y0.x1ec4g5p')) ||
                  (settings?.suggestedFriendsDisabled && element.classList?.contains('xrvj5dj') && element.classList?.contains('xl463y0')) ||
                  (settings?.hideStoriesOnMainPage && element.querySelector?.('[data-pagelet="story_tray"]')) ||
                  (settings?.hideStoriesOnMainPage && element.matches?.('[data-pagelet="story_tray"]')) ||
                  (settings?.commentsDisabled && element.querySelector?.('ul._a9ym')) ||
                  (settings?.commentsDisabled && element.classList?.contains('_a9ym')) ||
                  (settings?.recommendationsDisabled && element.querySelector?.('a[href="/"]')) ||
                  (settings?.recommendationsDisabled && element.tagName?.toLowerCase() === 'a' && element.getAttribute?.('href') === '/')) {
                  removeElements();
                  break;
                }
              }
            }
          }
        }
      });
      observers.push(observer);

      observer.observe(document.body || document.documentElement, {
        childList: true,
        subtree: true
      });

      // Clean up all observers when context is invalidated
      ctx.onInvalidated(() => {
        observers.forEach(observer => observer.disconnect());
        observers.length = 0;
        processedHomeLinks.clear();
        commentObserverActive = false;
        homeLinksObserverActive = false;
      });
    };

    ctx.onInvalidated(blockFeedReelClicks(() => !!settings?.reelsFeedDisabled));

    // Initialize the removal logic
    initializeRemoval();

    // Listen for settings changes from the popup
    browser.storage.onChanged.addListener(async (changes, areaName) => {
      if (areaName === 'sync' && changes.settings) {
        settings = Settings.fromJSON(
          changes.settings.newValue as Parameters<typeof Settings.fromJSON>[0]
        );
        
        leaveReelsFeed();

        // Re-run all the removal functions when settings change
        const removeElements = () => {
          removeExplorePageLink();
          hideExploreGrid();
          removeReelsPageLink();
          removeSuggestedForYouOnMainPage();
          applyStoryTraySuggestionStyle();
          hideMainPageStories();
          syncStoryRow();
          waitForSuggestedFriendsAndRemove();
          removeStaticComments();
          waitForCommentIconsAndRemove();
          waitForHomeLinksAndRedirect();
        };
        
        removeElements();
      }
    });
  },
});