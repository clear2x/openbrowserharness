/** Search and generative-engine metadata derived from the publication manifest. */

import type { HeadConfig } from 'vitepress'
import { describe, expect, it } from 'vitest'
import { docsPages } from '../docs.ts'
import { pageHead, robotsTxt, siteOrigin, withDefaultHreflang } from '../.vitepress/seo.ts'

function attributes(head: HeadConfig[]): Record<string, string>[] {
  return head.map(([, attrs]) => attrs)
}

function meta(head: HeadConfig[], key: 'name' | 'property' | 'rel' | 'hreflang', value: string): string | undefined {
  return attributes(head).find(attrs => attrs[key] === value)?.content
}

function href(head: HeadConfig[], rel: string): string | undefined {
  return attributes(head).find(attrs => attrs.rel === rel)?.href
}

function jsonLd(head: HeadConfig[]): string[] {
  return head
    .filter(([tag, attrs]) => tag === 'script' && attrs.type === 'application/ld+json')
    .map(([, , content]) => content ?? '')
}

describe('pageHead', () => {
  const home = pageHead(
    {
      relativePath: 'index.md',
      title: 'OpenBrowserHarness — 浏览器里的 AI 智能体扩展',
      description: '浏览器里的 AI 智能体扩展。',
    },
    { base: '/', fallbackDescription: 'Fallback.', faq: [{ q: '需要账号吗?', a: '不需要。' }] },
  )

  it('publishes canonical, robots, and social tags on the home route', () => {
    expect(meta(home, 'name', 'robots')).toContain('max-image-preview:large')
    expect(meta(home, 'property', 'og:type')).toBe('website')
    expect(meta(home, 'property', 'og:url')).toBe(`${siteOrigin}/`)
    expect(meta(home, 'property', 'og:description')).toBe('浏览器里的 AI 智能体扩展。')
    expect(href(home, 'canonical')).toBe(`${siteOrigin}/`)
  })

  it('emits reciprocal hreflang and the raw-Markdown alternate', () => {
    const links = attributes(home).filter(attrs => attrs.rel === 'alternate')
    expect(links).toContainEqual({ rel: 'alternate', type: 'text/markdown', title: 'Markdown', href: `${siteOrigin}/index.md` })
    expect(links).toContainEqual({ rel: 'alternate', hreflang: 'zh-CN', href: `${siteOrigin}/` })
    expect(links).toContainEqual({ rel: 'alternate', hreflang: 'en-US', href: `${siteOrigin}/en/` })
    expect(links).toContainEqual({ rel: 'alternate', hreflang: 'x-default', href: `${siteOrigin}/` })
  })

  it('publishes the application, website, organization, and FAQ graph', () => {
    const graph = jsonLd(home).join('\n')
    for (const type of ['Organization', 'WebSite', 'SoftwareApplication', 'FAQPage']) {
      expect(graph, type).toContain(`"@type":"${type}"`)
    }
    expect(graph).toContain('需要账号吗?')
    expect(graph).not.toContain('TechArticle')
  })

  it('marks a documentation page as an article with breadcrumbs', () => {
    const page = docsPages.find(candidate => candidate.route === 'guide/quickstart.md')
    expect(page).toBeDefined()
    const head = pageHead(
      { relativePath: 'guide/quickstart.md', title: '快速开始', description: '构建并以解压缩方式加载扩展。' },
      { base: '/', fallbackDescription: 'Fallback.' },
    )
    expect(meta(head, 'property', 'og:type')).toBe('article')
    expect(meta(head, 'property', 'article:section')).toBe(page?.section)
    expect(href(head, 'canonical')).toBe(`${siteOrigin}/guide/quickstart`)
    const graph = jsonLd(head).join('\n')
    expect(graph).toContain('"@type":"TechArticle"')
    expect(graph).toContain('"@type":"BreadcrumbList"')
    expect(graph).toContain('"description":"构建并以解压缩方式加载扩展。"')
    expect(graph).toContain('"inLanguage":"zh-CN"')
  })

  it('points the English tree at the Chinese default', () => {
    const head = pageHead(
      { relativePath: 'en/guide/quickstart.md', title: 'Quick start', description: 'Build the extension.' },
      { base: '/', fallbackDescription: 'Fallback.' },
    )
    const links = attributes(head).filter(attrs => attrs.rel === 'alternate')
    expect(links).toContainEqual({ rel: 'alternate', hreflang: 'en-US', href: `${siteOrigin}/en/guide/quickstart` })
    expect(links).toContainEqual({ rel: 'alternate', hreflang: 'x-default', href: `${siteOrigin}/guide/quickstart` })
    expect(meta(head, 'property', 'og:locale')).toBe('en_US')
  })

  it('omits hreflang when both trees project the same language', () => {
    const page = docsPages.find(candidate => candidate.route.endsWith('cordis-api/inherited.md'))
    expect(page).toBeDefined()
    const head = pageHead(
      { relativePath: page?.route ?? '', title: 'Inherited API', description: 'English-only generated reference.' },
      { base: '/', fallbackDescription: 'Fallback.' },
    )
    expect(attributes(head).filter(attrs => attrs.hreflang !== undefined)).toHaveLength(0)
    expect(attributes(head).filter(attrs => attrs.type === 'text/markdown')).toHaveLength(1)
  })

  it('keeps the generated 404 page out of the index', () => {
    expect(pageHead({ relativePath: '404.md', isNotFound: true }, { base: '/', fallbackDescription: 'Fallback.' }))
      .toEqual([['meta', { name: 'robots', content: 'noindex, nofollow' }]])
  })
})

describe('robotsTxt', () => {
  const text = robotsTxt('/')

  it('allows every crawler and names the sitemap', () => {
    expect(text.startsWith('# OpenBrowserHarness documentation\n')).toBe(true)
    expect(text).toContain('User-agent: *\nAllow: /')
    expect(text).toContain(`Sitemap: ${siteOrigin}/sitemap.xml`)
    expect(text.endsWith('\n')).toBe(true)
  })

  it('names the AI answer engines explicitly', () => {
    for (const agent of ['GPTBot', 'OAI-SearchBot', 'ClaudeBot', 'PerplexityBot', 'Google-Extended', 'CCBot']) {
      expect(text, agent).toContain(`User-agent: ${agent}\nAllow: /`)
    }
  })
})

describe('withDefaultHreflang', () => {
  const links = [
    { lang: 'zh-CN', url: `${siteOrigin}/guide/quickstart` },
    { lang: 'en-US', url: `${siteOrigin}/en/guide/quickstart` },
  ]

  it('points x-default at the root tree', () => {
    const [item] = withDefaultHreflang([{ url: `${siteOrigin}/en/guide/quickstart`, links }], '/')
    expect(item?.links).toContainEqual({ lang: 'x-default', url: `${siteOrigin}/guide/quickstart` })
  })

  it('maps the English home to the site root', () => {
    const [item] = withDefaultHreflang([{ url: `${siteOrigin}/en/`, links }], '/')
    expect(item?.links).toContainEqual({ lang: 'x-default', url: `${siteOrigin}/` })
  })

  it('maps the site-relative URLs VitePress passes to transformItems', () => {
    const [page] = withDefaultHreflang([{ url: 'en/guide/quickstart', links }], '/')
    expect(page?.links).toContainEqual({ lang: 'x-default', url: 'guide/quickstart' })
    const [home] = withDefaultHreflang([{ url: 'en/', links }], '/')
    expect(home?.links).toContainEqual({ lang: 'x-default', url: '' })
  })

  it('leaves entries without locale alternates and existing defaults alone', () => {
    const plain = { url: `${siteOrigin}/guide/quickstart` }
    expect(withDefaultHreflang([plain], '/')[0]).toBe(plain)
    const complete = { url: `${siteOrigin}/guide/quickstart`, links: [...links, { lang: 'x-default', url: `${siteOrigin}/guide/quickstart` }] }
    expect(withDefaultHreflang([complete], '/')[0]?.links).toHaveLength(3)
  })
})
