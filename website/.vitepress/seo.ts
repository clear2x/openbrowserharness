/**
 * Search and generative-engine metadata for the documentation site.
 *
 * Every published route gets canonical, Open Graph, Twitter-card, robots,
 * hreflang, raw-Markdown, and JSON-LD tags from the publication manifest, so a
 * page's title, description, language pairing, and structured-data graph cannot
 * drift from the routes the site actually serves.
 */

import type { HeadConfig } from 'vitepress'
import { docsPages, type DocsLocale, type DocsPage } from '../docs.ts'

/** Site identity shared by the VitePress configuration and the generated indexes. */
export const siteIdentity = {
  title: 'OpenBrowserHarness',
  description: '跑在浏览器里的 AI 智能体扩展——在你批准下拟人化地驱动真实网页',
} as const

/** Origin the deployed site answers on; canonical, social, and sitemap URLs must be absolute. */
export const siteOrigin = 'https://openbrowserharness.opmio.app'

/** Public repository of the extension. */
export const repositoryUrl = 'https://github.com/clear2x/openbrowserharness'

/** Chrome Web Store listing of the extension. */
export const chromeStoreUrl = 'https://chromewebstore.google.com/detail/bleodidoeedilojmbklkcbelamehbimj'

/** Edge Add-ons listing of the extension. */
export const edgeStoreUrl = 'https://microsoftedge.microsoft.com/addons/detail/hfhgnobjheiffkedldooeehanpamocni'

/** A translated question and answer shown on a locale's landing page. */
export interface FaqEntry {
  /** Question text. */
  q: string
  /** Plain-text answer. */
  a: string
}

/**
 * Facts that differ between the two locales' social cards: the Open Graph
 * locale tags and the share image published from `public/`.
 */
interface SocialCard {
  /** Open Graph locale of the route tree, in `language_TERRITORY` form. */
  locale: string
  /** Open Graph locale of the other route tree. */
  alternateLocale: string
  /** Share image file name inside `public/`. */
  image: string
  /** Alt text describing that image for social clients. */
  imageAlt: string
}

/** Social-card facts keyed by locale. */
const socialCards = {
  root: {
    locale: 'zh_CN',
    alternateLocale: 'en_US',
    image: 'og-zh.png',
    imageAlt: 'OpenBrowserHarness —— 住在你浏览器里的智能体',
  },
  en: {
    locale: 'en_US',
    alternateLocale: 'zh_CN',
    image: 'og-en.png',
    imageAlt: 'OpenBrowserHarness — the agent that lives in your browser',
  },
} satisfies Record<DocsLocale, SocialCard>

/** Source path of each locale's home route. */
export const homeRoutes: Record<DocsLocale, string> = { root: 'index.md', en: 'en/index.md' }

/** BCP 47 tag of the content each locale tree serves. */
const contentLanguage: Record<DocsLocale, string> = { root: 'zh-CN', en: 'en-US' }

/** Locale whose route tree owns a page. */
function pageLocale(relativePath: string): DocsLocale {
  return relativePath.startsWith('en/') ? 'en' : 'root'
}

/**
 * Route path of a page, in the form a browser requests it.
 *
 * @param relativePath Page path relative to the VitePress source root.
 * @returns Leading-slash route, carrying a trailing slash on directory index routes.
 */
export function routePath(relativePath: string): string {
  return `/${relativePath.replace(/\.md$/, '')}`.replace(/index$/, '')
}

/**
 * Absolute URL of a site path. Search and social clients resolve nothing
 * relatively, so every published URL is built here.
 *
 * @param base Site base path, carrying its leading and trailing slashes.
 * @param path Leading-slash site path such as `/en/guide/quickstart` or `/og-en.png`.
 * @returns Absolute https URL under the configured base.
 */
export function absoluteUrl(base: string, path: string): string {
  return `${siteOrigin}${base}${path.replace(/^\//, '')}`
}

/** Manifest entry served at a source-relative page path. */
function manifestPage(relativePath: string): DocsPage | undefined {
  return docsPages.find(page => page.route === relativePath)
}

/** Route of the page's counterpart in the other locale tree. */
function counterpartRoute(route: string): string {
  return route.startsWith('en/') ? route.slice(3) : `en/${route}`
}

/** Absolute URL of the page's raw-Markdown twin. */
function rawMarkdownUrl(route: string, base: string): string {
  const path = routePath(route)
  return absoluteUrl(base, path === '/' ? '/index.md' : `${path.replace(/\/$/, '')}.md`)
}

/**
 * `Organization` node shared by every structured-data graph.
 *
 * @param base Site base path.
 * @returns The organization document with a stable `@id`.
 */
function organizationDocument(base: string) {
  const home = absoluteUrl(base, '/')
  return {
    '@type': 'Organization',
    '@id': `${home}#organization`,
    name: siteIdentity.title,
    url: repositoryUrl,
    logo: absoluteUrl(base, 'apple-touch-icon.png'),
    sameAs: [repositoryUrl, chromeStoreUrl, edgeStoreUrl],
  }
}

/**
 * `WebSite` node naming the documentation site.
 *
 * @param base Site base path.
 * @param description Locale-aware site description.
 * @returns The website document with a stable `@id`.
 */
function websiteDocument(base: string, description: string) {
  const home = absoluteUrl(base, '/')
  return {
    '@type': 'WebSite',
    '@id': `${home}#website`,
    name: siteIdentity.title,
    url: home,
    description,
    inLanguage: ['zh-CN', 'en-US'],
    publisher: { '@id': `${home}#organization` },
  }
}

/**
 * `SoftwareApplication` node describing the extension itself.
 *
 * @param url Absolute URL of the home route publishing the document.
 * @param description Locale-aware one-line description.
 * @param locale Locale of the publishing page.
 * @param base Site base path.
 * @returns The application document.
 */
function applicationDocument(url: string, description: string, locale: DocsLocale, base: string) {
  return {
    '@type': 'SoftwareApplication',
    '@id': `${url}#software`,
    name: siteIdentity.title,
    applicationCategory: 'BrowserApplication',
    operatingSystem: 'Chrome, Edge',
    url,
    description,
    inLanguage: contentLanguage[locale],
    license: 'https://opensource.org/license/mit',
    offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
    publisher: { '@id': `${absoluteUrl(base, '/')}#organization` },
    sameAs: [chromeStoreUrl, edgeStoreUrl],
  }
}

/**
 * `FAQPage` node mirroring the landing page's visible questions.
 *
 * @param url Absolute URL of the landing route.
 * @param faq Questions the landing page answers.
 * @returns The FAQ document.
 */
function faqDocument(url: string, faq: readonly FaqEntry[]) {
  return {
    '@type': 'FAQPage',
    '@id': `${url}#faq`,
    mainEntity: faq.map(item => ({
      '@type': 'Question',
      name: item.q,
      acceptedAnswer: { '@type': 'Answer', text: item.a },
    })),
  }
}

/**
 * `TechArticle` node for one documentation page.
 *
 * @param page Manifest entry being rendered.
 * @param title Rendered page title.
 * @param description Rendered page description.
 * @param url Absolute URL of the page.
 * @param base Site base path.
 * @returns The article document.
 */
function articleDocument(page: DocsPage, title: string, description: string, url: string, base: string) {
  return {
    '@type': 'TechArticle',
    '@id': `${url}#article`,
    headline: title,
    description,
    inLanguage: page.contentLocale,
    url,
    mainEntityOfPage: url,
    isPartOf: { '@id': `${absoluteUrl(base, '/')}#website` },
    author: { '@id': `${absoluteUrl(base, '/')}#organization` },
    publisher: { '@id': `${absoluteUrl(base, '/')}#organization` },
  }
}

/**
 * Two-level `BreadcrumbList` for a documentation page.
 *
 * @param title Rendered page title.
 * @param url Absolute URL of the page.
 * @param locale Locale whose home route starts the trail.
 * @param base Site base path.
 * @returns The breadcrumb document.
 */
function breadcrumbDocument(title: string, url: string, locale: DocsLocale, base: string) {
  return {
    '@type': 'BreadcrumbList',
    '@id': `${url}#breadcrumb`,
    itemListElement: [
      {
        '@type': 'ListItem',
        position: 1,
        name: locale === 'root' ? '首页' : 'Home',
        item: absoluteUrl(base, locale === 'root' ? '/' : '/en/'),
      },
      { '@type': 'ListItem', position: 2, name: title, item: url },
    ],
  }
}

/**
 * One JSON-LD script tag, with `<` escaped so page text cannot close it.
 *
 * @param document Structured-data document to serialize.
 * @returns The `application/ld+json` head entry.
 */
function jsonLdScript(document: object): HeadConfig {
  return ['script', { type: 'application/ld+json' }, JSON.stringify(document).replaceAll('<', '\\u003c')]
}

/**
 * Reciprocal hreflang links between a page and its other-locale counterpart.
 *
 * Both trees publish every route, so the pair exists even when one side
 * projects the other language's source; that fallback case emits nothing
 * because claiming two languages for one text would be false.
 *
 * @param page Manifest entry being rendered.
 * @param base Site base path.
 * @returns Alternate-language link tags, including `x-default`.
 */
function hreflangLinks(page: DocsPage, base: string): HeadConfig[] {
  const counterpart = manifestPage(counterpartRoute(page.route))
  if (counterpart === undefined || counterpart.contentLocale === page.contentLocale) return []
  const defaultPage = page.locale === 'root' ? page : counterpart
  return [
    ['link', { rel: 'alternate', hreflang: page.contentLocale, href: absoluteUrl(base, routePath(page.route)) }],
    ['link', { rel: 'alternate', hreflang: counterpart.contentLocale, href: absoluteUrl(base, routePath(counterpart.route)) }],
    ['link', { rel: 'alternate', hreflang: 'x-default', href: absoluteUrl(base, routePath(defaultPage.route)) }],
  ]
}

/** Inputs a page supplies about itself; VitePress resolves the fallbacks. */
export interface PageHeadInput {
  /** Page path relative to the VitePress source root. */
  relativePath: string
  /** Rendered title, or an empty string when the page has none. */
  title?: string | undefined
  /** Rendered description, or an empty string when the page has none. */
  description?: string | undefined
  /** Whether VitePress generated this page for an unknown route. */
  isNotFound?: boolean | undefined
}

/** Site-level inputs shared by every route. */
export interface PageHeadOptions {
  /** Site base path, carrying its leading and trailing slashes. */
  base: string
  /** Description inherited when the page declares none. */
  fallbackDescription: string
  /** Landing questions to publish as `FAQPage`; only the home routes pass this. */
  faq?: readonly FaqEntry[] | undefined
}

/**
 * Canonical, social, robots, hreflang, raw-Markdown, and JSON-LD tags for one
 * route.
 *
 * @param input Facts the rendered page supplies about itself.
 * @param options Site-level base path, fallback description, and landing FAQ.
 * @returns Head tags merged after the static site head.
 */
export function pageHead(input: PageHeadInput, options: PageHeadOptions): HeadConfig[] {
  if (input.isNotFound === true) return [['meta', { name: 'robots', content: 'noindex, nofollow' }]]
  const locale = pageLocale(input.relativePath)
  const page = manifestPage(input.relativePath)
  const card = socialCards[locale]
  const url = absoluteUrl(options.base, routePath(input.relativePath))
  const title = input.title?.trim() || siteIdentity.title
  const description = input.description?.trim() || options.fallbackDescription
  const image = absoluteUrl(options.base, `/${card.image}`)
  const isHome = homeRoutes[locale] === input.relativePath
  const tags: HeadConfig[] = [
    ['meta', { name: 'robots', content: 'index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1' }],
    ['meta', { property: 'og:type', content: isHome ? 'website' : 'article' }],
    ['meta', { property: 'og:site_name', content: siteIdentity.title }],
    ['meta', { property: 'og:title', content: title }],
    ['meta', { property: 'og:description', content: description }],
    ['meta', { property: 'og:url', content: url }],
    ['meta', { property: 'og:image', content: image }],
    ['meta', { property: 'og:image:type', content: 'image/png' }],
    ['meta', { property: 'og:image:width', content: '1200' }],
    ['meta', { property: 'og:image:height', content: '630' }],
    ['meta', { property: 'og:image:alt', content: card.imageAlt }],
    ['meta', { property: 'og:locale', content: card.locale }],
    ['meta', { property: 'og:locale:alternate', content: card.alternateLocale }],
    ['meta', { name: 'twitter:card', content: 'summary_large_image' }],
    ['meta', { name: 'twitter:title', content: title }],
    ['meta', { name: 'twitter:description', content: description }],
    ['meta', { name: 'twitter:image', content: image }],
    ['meta', { name: 'twitter:image:alt', content: card.imageAlt }],
    ['link', { rel: 'canonical', href: url }],
  ]
  if (page !== undefined) {
    tags.push(['link', { rel: 'alternate', type: 'text/markdown', title: 'Markdown', href: rawMarkdownUrl(page.route, options.base) }])
    tags.push(...hreflangLinks(page, options.base))
  }
  if (page !== undefined && !isHome) tags.push(['meta', { property: 'article:section', content: page.section }])
  if (isHome) {
    tags.push(['link', { rel: 'alternate', type: 'text/plain', title: 'llms.txt', href: absoluteUrl(options.base, 'llms.txt') }])
  }

  const graph: object[] = [organizationDocument(options.base), websiteDocument(options.base, options.fallbackDescription)]
  if (isHome) {
    graph.push(applicationDocument(url, description, locale, options.base))
    if (options.faq !== undefined && options.faq.length > 0) graph.push(faqDocument(url, options.faq))
  } else if (page !== undefined) {
    graph.push(articleDocument(page, title, description, url, options.base))
    graph.push(breadcrumbDocument(title, url, locale, options.base))
  }
  for (const document of graph) tags.push(jsonLdScript(document))
  return tags
}

/** AI assistants and answer engines the published documentation welcomes. */
const ANSWER_ENGINE_AGENTS = [
  'GPTBot', 'OAI-SearchBot', 'ChatGPT-User',
  'ClaudeBot', 'Claude-SearchBot', 'Claude-User',
  'PerplexityBot', 'Perplexity-User',
  'Google-Extended', 'Applebot-Extended',
  'CCBot', 'meta-externalagent', 'Amazonbot', 'YouBot', 'cohere-ai',
]

/**
 * `robots.txt` for the deployed site.
 *
 * The default group allows every route; the named groups make the same grant
 * explicit for AI crawlers a site can otherwise be assumed to exclude. Raw
 * Markdown twins and the llms indexes are intentionally crawlable.
 *
 * @param base Site base path, carrying its leading and trailing slashes.
 * @returns robots.txt content ending in one newline.
 */
export function robotsTxt(base: string): string {
  const lines = [
    '# OpenBrowserHarness documentation',
    'User-agent: *',
    'Allow: /',
    '',
    '# AI assistants and answer engines may read the published docs and their Markdown twins.',
  ]
  for (const agent of ANSWER_ENGINE_AGENTS) lines.push('', `User-agent: ${agent}`, 'Allow: /')
  lines.push('', `Sitemap: ${absoluteUrl(base, 'sitemap.xml')}`)
  return `${lines.join('\n')}\n`
}

/** The subset of a sitemap entry this module reads and preserves. */
interface SitemapItemLike {
  /** Absolute URL of the entry. */
  url: string
  /** Locale alternates the sitemap writer serializes as `xhtml:link` elements. */
  links?: readonly { lang: string; url: string }[]
}

/**
 * Map an English-tree sitemap URL to the root tree's same route.
 *
 * VitePress hands `transformItems` site-relative URLs and the sitemap writer
 * resolves them against the hostname, but a direct call (and the tests) may
 * pass absolute URLs; both forms are handled.
 *
 * @param url Entry URL, absolute or site-relative.
 * @param origin Absolute site root with its trailing slash.
 * @returns The matching root-tree URL in the same form as the input.
 */
function defaultLocaleUrl(url: string, origin: string): string {
  const absolute = url.startsWith(origin)
  const path = (absolute ? url.slice(origin.length) : url).replace(/^\//, '')
  if (path === 'en' || path === 'en/') return absolute ? origin : ''
  if (!path.startsWith('en/')) return url
  const target = path.slice(3)
  return absolute ? `${origin}${target}` : target
}

/**
 * Add the `x-default` alternate to each sitemap entry that already declares
 * locale alternates, pointing at the Chinese tree's same route.
 *
 * VitePress emits the zh/en alternates but no default; the default locale of
 * this site is the root tree, so stripping the `/en` prefix yields it.
 *
 * @param items Sitemap entries VitePress produced.
 * @param base Site base path, carrying its leading and trailing slashes.
 * @returns Entries with `x-default` appended.
 */
export function withDefaultHreflang<T extends SitemapItemLike>(items: readonly T[], base: string): T[] {
  const origin = `${siteOrigin}${base}`
  return items.map((item) => {
    const links = [...(item.links ?? [])]
    if (links.length === 0 || links.some(link => link.lang === 'x-default')) return item
    links.push({ lang: 'x-default', url: defaultLocaleUrl(item.url, origin) })
    return { ...item, links }
  })
}
