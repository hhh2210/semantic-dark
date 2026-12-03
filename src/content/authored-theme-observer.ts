import {BOOLEAN_DARK_ATTRIBUTES, THEME_ATTRIBUTES} from './theme-markers';

const ROOT_THEME_ATTRIBUTES = ['class', 'style', ...THEME_ATTRIBUTES, ...BOOLEAN_DARK_ATTRIBUTES] as const;
const STYLESHEET_ATTRIBUTES = [
  'content', 'disabled', 'href', 'media', 'name', 'rel', 'title', 'type',
] as const;
const HEAD_THEME_ATTRIBUTES = ['class', 'style', 'id', ...STYLESHEET_ATTRIBUTES] as const;
const DOCUMENT_THEME_OPTIONS: MutationObserverInit = {
  childList: true, subtree: true, characterData: true,
  attributes: true, attributeOldValue: true, attributeFilter: [...STYLESHEET_ATTRIBUTES],
};
const THEME_NODE_SELECTOR = [
  'style:not([data-semantic-dark-sheet])',
  'link[rel~="stylesheet" i]',
  'meta[name="color-scheme" i]',
].join(',');

/** Watches only authored signals capable of changing the page color scheme. */
export class AuthoredThemeObserver {
  private observer: MutationObserver | null = null;
  private observedRoot: HTMLElement | null = null;
  private observedHead: HTMLHeadElement | null = null;
  private observedBody: HTMLElement | null = null;
  private suspensionDepth = 0;
  private waitingForPageContent = false;

  constructor(private readonly onChange: (stylesChanged: boolean, loadedStylesheet?: Element) => void) {}

  private readonly notifyForLoadedStyle = (event: Event): void => {
    if (this.suspensionDepth > 0 || !this.observer) return;
    if (!(event.target instanceof HTMLLinkElement || event.target instanceof HTMLStyleElement)) return;
    if (!event.target.matches(THEME_NODE_SELECTOR) ||
      event.target.closest('[data-semantic-dark-sheet],[data-semantic-dark-ui]')) return;
    this.onChange(true, event.target);
  };

  start(): void {
    this.stop();
    this.observer = new MutationObserver((records) => {
      this.observeThemeContainers();
      const changes = records.filter(isAuthoredThemeMutation);
      if (changes.length > 0 || (this.waitingForPageContent && records.some(addsPageContent))) {
        // One recheck per sample, even if hydration arrives in many batches.
        this.waitingForPageContent = false;
        this.onChange(changes.some(stylesChanged));
      }
    });
    this.observer.observe(document, DOCUMENT_THEME_OPTIONS);
    this.observeThemeContainers();
    document.addEventListener('load', this.notifyForLoadedStyle, true);
  }

  stop(): void {
    this.suspensionDepth = 0;
    this.waitingForPageContent = false;
    this.observer?.disconnect();
    this.observer = null;
    this.observedRoot = null;
    this.observedHead = null;
    this.observedBody = null;
    document.removeEventListener('load', this.notifyForLoadedStyle, true);
  }

  watchForPageContent(waiting: boolean): void {
    this.waitingForPageContent = waiting;
  }

  suspend(): void {
    if (!this.observer || this.suspensionDepth++ > 0) return;
    this.observer.takeRecords();
    this.observer.disconnect();
    this.observedRoot = null;
    this.observedHead = null;
    this.observedBody = null;
  }

  resume(): void {
    if (!this.observer || this.suspensionDepth === 0 || --this.suspensionDepth > 0) return;
    this.observer.observe(document, DOCUMENT_THEME_OPTIONS);
    this.observeThemeContainers();
  }

  private observeThemeContainers(): void {
    if (!this.observer) return;
    const root = document.documentElement;
    if (root && root !== this.observedRoot) {
      this.observer.observe(root, {
        attributes: true,
        attributeFilter: [...ROOT_THEME_ATTRIBUTES],
        attributeOldValue: true,
      });
      this.observedRoot = root;
    }
    if (document.head && document.head !== this.observedHead) {
      this.observer.observe(document.head, {
        attributes: true,
        attributeFilter: [...HEAD_THEME_ATTRIBUTES],
        attributeOldValue: true,
        characterData: true,
        subtree: true,
      });
      this.observedHead = document.head;
    }
    if (document.body && document.body !== this.observedBody) {
      this.observer.observe(document.body, {
        attributes: true,
        attributeFilter: [...ROOT_THEME_ATTRIBUTES],
        attributeOldValue: true,
      });
      this.observedBody = document.body;
    }
  }
}

function addsPageContent(record: MutationRecord): boolean {
  return (record.type === 'characterData' || record.addedNodes.length > 0) &&
    document.body?.contains(record.target) === true;
}

function isAuthoredThemeMutation(record: MutationRecord): boolean {
  if (record.type === 'characterData') {
    const style = record.target.parentElement?.closest('style');
    return style != null && !style.closest('[data-semantic-dark-sheet],[data-semantic-dark-ui]');
  }
  if (record.type === 'attributes') {
    if (record.attributeName === 'id') {
      return record.target instanceof HTMLLinkElement &&
        (record.oldValue === '__css-map__' || record.target.id === '__css-map__');
    }
    if (record.target instanceof Element &&
      record.target.closest('[data-semantic-dark-sheet],[data-semantic-dark-ui]')) return false;
    if (record.attributeName?.startsWith('data-semantic-dark-')) return false;
    if (record.attributeName === 'style' && record.target instanceof Element &&
      authoredInlineStyle(record.oldValue ?? '') ===
        authoredInlineStyle(record.target.getAttribute('style') ?? '')) return false;
    if (record.target === document.documentElement || record.target === document.body) {
      return record.attributeName !== null &&
        (ROOT_THEME_ATTRIBUTES as readonly string[]).includes(record.attributeName);
    }
    if (record.target === document.head) return true;
    if (record.target instanceof HTMLLinkElement && record.attributeName === 'rel' &&
      (record.oldValue ?? '').toLowerCase().split(/\s+/).includes('stylesheet')) return true;
    return record.target instanceof Element && record.target.matches(THEME_NODE_SELECTOR);
  }
  if (record.target instanceof Element && record.target.matches('style') &&
    !record.target.closest('[data-semantic-dark-sheet],[data-semantic-dark-ui]')) return true;
  return [...record.addedNodes, ...record.removedNodes].some((node) => isThemeNode(node));
}

function stylesChanged(record: MutationRecord): boolean {
  if (record.type === 'childList') {
    if (record.target instanceof Element && record.target.matches('style')) return true;
    return [...record.addedNodes, ...record.removedNodes].some((node) => isThemeNode(node, false));
  }
  return record.type === 'characterData' || record.attributeName === 'style' ||
    (record.target !== document.documentElement && record.target !== document.body);
}

function isThemeNode(node: Node, includeContainers = true): boolean {
  const element = node instanceof Element ? node :
    includeContainers ? node.parentElement : node.parentElement?.closest('style');
  if (!element || element.closest('[data-semantic-dark-sheet],[data-semantic-dark-ui]')) return false;
  return (includeContainers && element.matches('html,head,body')) || element.matches(THEME_NODE_SELECTOR) ||
    [...element.querySelectorAll(THEME_NODE_SELECTOR)].some((child) =>
      !child.closest('[data-semantic-dark-sheet],[data-semantic-dark-ui]'));
}

function authoredInlineStyle(value: string): string {
  return value
    .split(';')
    .map((declaration) => declaration.trim())
    .filter((declaration) => declaration && !declaration.startsWith('--semantic-dark-'))
    .sort()
    .join(';');
}
