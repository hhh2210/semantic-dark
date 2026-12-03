import type {NativeThemeDecision} from './native-theme-evidence';
import {
  matchOfficialThemeSite,
  type OfficialThemeMutation,
  type OfficialThemeSite,
} from './official-theme-catalog';
import {
  BOOLEAN_DARK_ATTRIBUTES,
  darkBooleanValueFor,
  darkClassForLightClass,
  darkValueForThemeToken,
  THEME_ATTRIBUTES,
} from './theme-markers';

export type OfficialThemeSource =
  | 'none'
  | 'catalog'
  | 'theme-attribute'
  | 'theme-class'
  | 'stylesheet'
  | 'catalog+generic'
  | 'mixed';

export type OfficialThemeRecipe = OfficialThemeMutation | {
  type: 'stylesheet';
  link: HTMLLinkElement;
  disabled: boolean;
  media: string;
  replacement?: {id: string; from: string; to: string};
};

export interface OfficialThemeProbe {
  capable: boolean;
  source: OfficialThemeSource;
  catalogId: string | null;
  recipes: OfficialThemeRecipe[];
  targets: {html: Element | null; body: Element | null};
}

const DARK_STYLESHEET_TITLE = /\b(dark|night|black|nocturne)\b/i;
const BILIBILI_PALETTE = 'https://s1.hdslb.com/bfs/seed/jinkela/short/bili-theme/';

export function probeOfficialTheme(root: Document, host: string): OfficialThemeProbe {
  const site = matchOfficialThemeSite(host);
  const generic = genericRecipes(root);
  const palette = site?.id === 'bilibili' ? root.getElementById('__css-map__') : null;
  const recipes = [...(site?.mutations ?? []), ...generic];
  if (palette instanceof HTMLLinkElement && palette.parentElement === root.head && isStylesheetLink(palette) &&
    palette.rel.toLowerCase() === 'stylesheet' && !palette.disabled && !palette.integrity &&
    palette.href === BILIBILI_PALETTE + 'light.css') {
    recipes.push({
      type: 'stylesheet', link: palette, disabled: false, media: palette.media,
      replacement: {id: palette.id, from: palette.href, to: BILIBILI_PALETTE + 'dark.css'},
    });
  }
  return {
    capable: recipes.length > 0,
    source: probeSource(site, generic),
    catalogId: site?.id ?? null,
    recipes: dedupeRecipes(recipes),
    targets: {html: root.documentElement, body: root.body},
  };
}

/** Root contracts can cooperate; alternative CSS variants must not be combined. */
export function officialThemeCandidates(probe: OfficialThemeProbe): OfficialThemeRecipe[][] {
  const roots = probe.recipes.filter((recipe) => recipe.type !== 'stylesheet');
  const stylesheets = new Map<string | HTMLLinkElement, OfficialThemeRecipe[]>();
  const replacements: OfficialThemeRecipe[][] = [];
  for (const recipe of probe.recipes) {
    if (recipe.type !== 'stylesheet') continue;
    if (recipe.replacement) {
      replacements.push([...roots, recipe]);
      continue;
    }
    // A named style-sheet set may consist of several files with the same title.
    const key = recipe.link.title.trim() ? recipe.link.title : recipe.link;
    const group = stylesheets.get(key) ?? [];
    group.push(recipe);
    stylesheets.set(key, group);
  }
  return [
    ...replacements,
    ...(roots.length ? [roots] : []),
    ...[...stylesheets.values()].map((group) => [...roots, ...group]),
  ];
}

/** Snapshot resource fields as well as identity: a link can be repurposed in place. */
export function officialThemeRecipeKeys(probe: OfficialThemeProbe): Array<string | Element> {
  return [
    probe.targets.html ?? 'html-missing',
    probe.targets.body ?? 'body-missing',
    ...probe.recipes.flatMap((recipe): Array<string | Element> => {
      if (recipe.type === 'stylesheet') {
        return [recipe.link, JSON.stringify([recipe.link.href, recipe.link.title, recipe.link.rel,
          recipe.link.type, recipe.link.disabled, recipe.link.media, recipe.disabled, recipe.media])];
      }
      const target = probe.targets[recipe.target];
      const source = recipe.type === 'attribute' ? target?.getAttribute(recipe.name) :
        [...new Set([...recipe.add, ...(recipe.remove ?? [])])].sort()
          .map((token) => [token, target?.classList.contains(token)]);
      return [target ?? recipe.target, JSON.stringify([recipeKey(recipe), source])];
    }),
  ];
}

/** Official success needs visual dark, not only a marker we just wrote. */
export function officialThemeLooksApplied(decision: NativeThemeDecision): boolean {
  if (decision.kind !== 'native-dark') return false;
  const evidence = decision.evidence;
  if (decision.reason === 'dark-rendered-surfaces') return true;
  if (decision.reason === 'dark-color-scheme-without-light-conflict') {
    return !evidence.lightCanvas && evidence.knownSamples >= 3 && evidence.darkCoverage >= 0.4;
  }
  if (evidence.knownSamples >= 4 && evidence.darkCoverage >= 0.65 && evidence.lightCoverage <= 0.3) {
    return true;
  }
  if (evidence.knownSamples >= 3 && evidence.darkCoverage >= 0.5 && !evidence.lightCanvas) {
    return true;
  }
  return false;
}

export function genericRecipes(root: Document): OfficialThemeRecipe[] {
  return [
    ...rootAttributeRecipes(root),
    ...stylesheetRecipes(root),
  ];
}

function rootAttributeRecipes(root: Document): OfficialThemeRecipe[] {
  const recipes: OfficialThemeRecipe[] = [];
  for (const target of ['html', 'body'] as const) {
    const element = target === 'html' ? root.documentElement : root.body;
    if (!element) continue;
    for (const name of THEME_ATTRIBUTES) {
      const current = element.getAttribute(name);
      if (!current) continue;
      const dark = darkValueForThemeToken(current);
      if (dark && dark !== current) {
        recipes.push({type: 'attribute', target, name, value: dark});
      }
    }
    for (const name of BOOLEAN_DARK_ATTRIBUTES) {
      if (!element.hasAttribute(name)) continue;
      const dark = darkBooleanValueFor(element.getAttribute(name));
      if (dark) recipes.push({type: 'attribute', target, name, value: dark});
    }
    const remove: string[] = [];
    const add: string[] = [];
    for (const token of [...element.classList]) {
      const dark = darkClassForLightClass(token);
      if (!dark) continue;
      remove.push(token);
      add.push(dark);
    }
    if (add.length > 0) recipes.push({type: 'class', target, add, remove});
  }
  return recipes;
}

function stylesheetRecipes(root: Document): OfficialThemeRecipe[] {
  const recipes: OfficialThemeRecipe[] = [];
  for (const node of root.querySelectorAll('link')) {
    if (!(node instanceof HTMLLinkElement)) continue;
    if (!isStylesheetLink(node)) continue;
    if (!isDarkStylesheetCandidate(node)) continue;
    recipes.push({
      type: 'stylesheet',
      link: node,
      disabled: false,
      media: enabledStylesheetMedia(node.media),
    });
  }
  return recipes;
}

export function isStylesheetLink(link: HTMLLinkElement): boolean {
  return link.rel.toLowerCase().split(/\s+/).includes('stylesheet') &&
    (!link.type || link.type.trim().toLowerCase() === 'text/css') &&
    !!link.getAttribute('href') && !link.hasAttribute('data-semantic-dark-sheet');
}

function isDarkStylesheetCandidate(link: HTMLLinkElement): boolean {
  const title = link.title.trim();
  const media = link.media.trim().toLowerCase();
  const darkTitle = title.length > 0 && DARK_STYLESHEET_TITLE.test(title);
  const darkMedia = /prefers-color-scheme:\s*dark/.test(media);
  if (!darkTitle && !darkMedia) return false;
  const inertMedia = media === 'none' || media === 'not all';
  // An unselected alternate set can report disabled=false. Selecting that set
  // changes browser state we cannot restore through this link's properties.
  return link.disabled || inertMedia;
}

function enabledStylesheetMedia(media: string): string {
  const value = media.trim().toLowerCase();
  if (value === '' || value === 'none' || value === 'not all') return 'all';
  return media;
}

function probeSource(
  site: OfficialThemeSite | null,
  generic: readonly OfficialThemeRecipe[],
): OfficialThemeSource {
  if (site && generic.length > 0) return 'catalog+generic';
  if (site) return 'catalog';
  const kinds = new Set(generic.map((recipe) => recipe.type));
  if (kinds.size > 1) return 'mixed';
  if (kinds.has('stylesheet')) return 'stylesheet';
  if (kinds.has('class')) return 'theme-class';
  if (kinds.has('attribute')) return 'theme-attribute';
  return 'none';
}

function dedupeRecipes(recipes: readonly OfficialThemeRecipe[]): OfficialThemeRecipe[] {
  const seen = new Set<string | HTMLLinkElement>();
  const unique: OfficialThemeRecipe[] = [];
  for (const recipe of recipes) {
    const key = recipeKey(recipe);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(recipe);
  }
  return unique;
}

function recipeKey(recipe: OfficialThemeRecipe): string | HTMLLinkElement {
  if (recipe.type === 'attribute') return `attr:${recipe.target}:${recipe.name}:${recipe.value}`;
  if (recipe.type === 'stylesheet') {
    return recipe.link;
  }
  return `class:${recipe.target}:${[...recipe.add].sort().join(',')}:${[...(recipe.remove ?? [])].sort().join(',')}`;
}
