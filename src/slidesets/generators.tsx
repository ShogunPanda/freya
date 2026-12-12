import type { BuildContext } from '@perseveranza-pets/dante'
import type { IgnoreLike } from 'glob'
import type { ClientContext, CodeDefinition, ParsedSVG, Slide, SlideRenderer, Talk, Theme } from './models.ts'
import { existsSync } from 'node:fs'
import { hostname } from 'node:os'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cleanCssClasses, elapsed, renderCode, rootDir, sanitizeTabularOutputSnippet } from '@perseveranza-pets/dante'
import { getTsconfig } from 'get-tsconfig'
import { glob } from 'glob'
import markdownIt from 'markdown-it'
import { render } from 'preact-render-to-string'
import { rolldown } from 'rolldown'
import { generateSVGId } from '../components/svg.tsx'
import { isServiceWorkerEnabled, pusherConfig } from '../configuration.ts'
import { renderProjectPage } from '../pages.ts'
import { resolveSVG } from '../rendering/svg.tsx'
import { page } from '../templates/page.tsx'
import { serviceWorkerRegistration } from '../templates/service-workers.ts'
import { SlideComponent, Widgets } from '../templates/slide.tsx'
import { collectTalkImages, getCommon, getTalk, getTheme, imageExtensions, resolvePusher } from './loaders.ts'

interface Path {
  name: string
}

const codeCache = new Map<string, string>()
const tsconfigCache = new Map<string, unknown>()
const renderedCodeFormats = new WeakMap<CodeDefinition, ClientContext['exportingFormat']>()

const ignore: IgnoreLike = {
  ignored(p: Path): boolean {
    return p.name.startsWith('__')
  },
  childrenIgnored(p: Path): boolean {
    return p.name.startsWith('__')
  }
}

function camelCase(source: any): string {
  if (typeof source !== 'string' || !source.length) {
    return source
  }

  return source
    .toLowerCase()
    .replaceAll(/[^\d\sa-z]/g, ' ')
    .replaceAll(/(^.|\s.)/g, (...t) => t[1].toUpperCase())
}

function assetsSorter(left: string, right: string): number {
  if (left.startsWith('icons/') && !right.startsWith('icons/')) {
    return -1
  } else if (!left.startsWith('icons/') && right.startsWith('icons/')) {
    return 1
  }

  return left.localeCompare(right)
}

async function loadIcon(
  svgs: Record<string, ParsedSVG>,
  svgsDefinitions: string[],
  id: string,
  name: string
): Promise<void> {
  const iconName = `fa${camelCase(`${name}`).replaceAll(/\s/g, '')}`
  // Resolve Freya's dependency without requiring consumer-level hoisting.
  const { width, height, svgPathData } = await import(`@fortawesome/free-solid-svg-icons/${iconName}`)
  const definitionId = generateSVGId(svgsDefinitions.length)

  // Generate the ID
  svgs[id] = [definitionId, `0 0 ${width} ${height}`]
  svgsDefinitions.push(
    render(
      <svg id={definitionId} xmlns="http://www.w3.org/2000/svg" viewBox={`0 0 ${width} ${height}`}>
        {[svgPathData].flat(1).map((p, i) => (
          <path key={i} d={p} />
        ))}
      </svg>
    )
  )
}

export const markdownRenderer = markdownIt({
  html: true,
  breaks: true,
  linkify: true
})

// Preserve automatic links for bare domains, disabled by default in markdown-it 15.
markdownRenderer.linkify.set({ fuzzyLink: true })

export async function listThemeAndTalkImages(theme: string, talk: string): Promise<[string[], string[], string[]]> {
  // Keep preload and offline manifests in sync with the configurable resolution formats.
  const pattern = `**/*.{${[...imageExtensions].join(',')}}`
  const commonImagesPaths = await glob(pattern, {
    cwd: resolve(rootDir, 'src/themes/common/assets'),
    ignore
  })

  const themeImagesPaths = await glob(pattern, {
    cwd: resolve(rootDir, 'src/themes', theme, 'assets'),
    ignore
  })

  const talkImagesPaths = await glob(pattern, {
    cwd: resolve(rootDir, 'src/talks', talk, 'assets'),
    ignore
  })

  return [
    commonImagesPaths.sort(assetsSorter).map(a => `@common/${a}`),
    themeImagesPaths.sort(assetsSorter).map(a => `@theme/${a}`),
    talkImagesPaths.sort(assetsSorter).map(a => `@talk/${a}`)
  ]
}

export function renderNotes(slide: Slide): string {
  return slide.notes ? markdownRenderer.render(slide.notes) : ''
}

export function parseContent(cache: Record<string, string>, raw?: string): string {
  raw = raw?.toString()

  if (!raw) {
    return ''
  } else if (cache[raw]) {
    return raw
  }

  cache[raw] = markdownRenderer
    .render(raw)
    .replace(/^<p>/m, '')
    .replace(/<\/p>$/m, '')
    .trim()

  return cache[raw]
}

/** Convert HTML to plain text without interpreting Markdown. */
export function cleanHTML(raw: string): string {
  return raw
    .replaceAll(/<!--[\s\S]*?(?:-->|$)/g, '')
    .replaceAll(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replaceAll(/<\/?([a-z][a-z0-9:-]*)\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi, (_tag, name: string) =>
      /^(?:address|article|aside|blockquote|br|div|dl|dt|dd|fieldset|figcaption|figure|footer|form|h[1-6]|header|hr|li|main|nav|ol|p|pre|section|table|td|th|tr|ul)$/i.test(
        name
      )
        ? ' '
        : ''
    )
    .replaceAll(/&(?:#x[\da-f]+|#\d+|[a-z][a-z\d]+);/gi, entity => markdownRenderer.utils.unescapeAll(entity))
    .replaceAll(/\s+/g, ' ')
    .trim()
}

export async function ensureRenderedCode(
  code: CodeDefinition,
  exportingFormat: ClientContext['exportingFormat'] = 'html'
): Promise<void> {
  if (
    !code ||
    (code.rendered && (!renderedCodeFormats.has(code) || renderedCodeFormats.get(code) === exportingFormat))
  ) {
    return
  }

  // Rendered output is format-specific and must not become part of its own cache key.
  const cacheKey = JSON.stringify({ ...code, rendered: undefined, exportingFormat })
  const renderedCode = codeCache.get(cacheKey)

  if (renderedCode) {
    code.rendered = renderedCode
    renderedCodeFormats.set(code, exportingFormat)
    return
  }

  const userClasses = code.className ?? {}
  const classes: Record<string, string> = {}

  classes.root = cleanCssClasses('freya@code', userClasses.root)
  classes.line = cleanCssClasses('line', userClasses.line)
  classes.lineHighlighted = cleanCssClasses('highlighted', userClasses.lineHighlighted)
  classes.lineNotHighlighted = cleanCssClasses('not-highlighted', userClasses.lineNotHighlighted)
  classes.lineNumber = cleanCssClasses('line-number', userClasses.lineNumber)

  const { language, numbers, highlight } = code
  let content = code.content

  if (language === 'none') {
    content = sanitizeTabularOutputSnippet(content)
    if (exportingFormat === 'pptx') {
      // Dante inserts ZWNJ characters after table borders; they are unnecessary in PowerPoint.
      content = content.replaceAll('\u200C', '')
    }
  }

  code.rendered = await renderCode(content, language ?? '', numbers ?? false, highlight ?? '', classes)
  codeCache.set(cacheKey, code.rendered)
  renderedCodeFormats.set(code, exportingFormat)
}

async function loadData(
  context: BuildContext,
  theme: Theme,
  talk: Talk,
  file: string,
  clientData: Record<string, any>,
  serverData: Record<string, any>,
  key: string
): Promise<void> {
  if (!existsSync(file)) {
    return
  }

  const { setupClient, setupServer } = await import(file)

  if (typeof setupClient === 'function') {
    clientData[key] = await setupClient(context, theme, talk)
  }

  if (typeof setupServer === 'function') {
    serverData[key] = await setupServer(context, theme, talk)
  }
}

export async function prepareClientContext(context: BuildContext, theme: Theme, talk: Talk): Promise<ClientContext> {
  const content: Record<string, string> = {}
  const images: Record<string, string> = {}
  const svgsDefinitions: string[] = []
  const svgs: Record<string, ParsedSVG> = {}

  // Load UI icons
  await loadIcon(svgs, svgsDefinitions, 'arrow-left', 'chevron-left')
  await loadIcon(svgs, svgsDefinitions, 'arrow-right', 'chevron-right')
  await loadIcon(svgs, svgsDefinitions, 'navigator', 'table-cells')
  await loadIcon(svgs, svgsDefinitions, 'maximize', 'expand')
  await loadIcon(svgs, svgsDefinitions, 'minimize', 'compress')
  await loadIcon(svgs, svgsDefinitions, 'play', 'play')
  await loadIcon(svgs, svgsDefinitions, 'reset', 'arrow-rotate-left')
  await loadIcon(svgs, svgsDefinitions, 'close', 'xmark')

  // Load theme and talk data, if any
  const data: Record<string, any> = {}
  const serverData: Record<string, any> = {}

  const themeSetupFile = resolve(rootDir, 'src/themes', theme.id, 'setup.ts')
  const talkSetupFile = resolve(rootDir, 'src/talk', talk.id, 'setup.ts')

  await loadData(context, theme, talk, themeSetupFile, data, serverData, 'theme')
  await loadData(context, theme, talk, talkSetupFile, data, serverData, 'talk')

  // Prepare the client
  return {
    version: context.version,
    loaded: true,
    serviceWorkerEnabled: isServiceWorkerEnabled(context),
    id: talk.id,
    talk,
    theme,
    assets: { content, images, svgs, svgsDefinitions },
    dimensions: talk.config.dimensions,
    isProduction: context.isProduction,
    isExporting: context.extensions.freya.export ?? false,
    exportingFormat: context.extensions.freya.exportingFormat ?? 'html',
    pusher: pusherConfig
      ? {
          key: pusherConfig.key,
          cluster: pusherConfig.cluster,
          hostname: context.isProduction ? hostname() : undefined
        }
      : undefined,
    data,
    serverData
  }
}

export async function generateApplicationScript(
  _u1: BuildContext,
  clientContext: ClientContext,
  layoutsMap: Record<string, string>
): Promise<string> {
  const layouts: string[] = []
  const imports = Object.entries(layoutsMap).map(([id, path]) => {
    layouts.push(`"${id}": ${id}Layout`)
    return `import { default as ${id}Layout } from "${path}"`
  })

  const applicationPath = fileURLToPath(new URL('../components/application.js', import.meta.url))
  const replacements: Record<string, string> = {
    __replace_placeholder_context__: JSON.stringify(clientContext, null, 2),
    __replace_placeholder_layouts__: `{${layouts.join(', ')}}`,
    __replace_placeholder_imports__: imports.join('\n')
  }

  // Let Rolldown read the configured runtime without an explicit override.
  const jsxImportSource = getTsconfig(rootDir, 'tsconfig.json', tsconfigCache)?.config.compilerOptions?.jsxImportSource
  const bundled = await rolldown({
    input: applicationPath,
    treeshake: true,
    platform: 'browser',
    transform: jsxImportSource == null ? { jsx: { importSource: '@perseveranza-pets/freya/preact' } } : undefined,
    plugins: [
      {
        name: 'freya-application-placeholders',
        transform(code: string, id: string) {
          // Shared imports can reach this generator; replace placeholders only in the application template.
          if (id !== applicationPath) {
            return
          }

          return code.replace(/__replace_placeholder_(?:context|layouts|imports)__/g, key => replacements[key])
        }
      }
    ]
  })

  const generated = await bundled.generate({ format: 'esm', minify: true, comments: { legal: false } })
  return generated.output[0].code
}

export async function generatePage404(context: BuildContext): Promise<string> {
  return renderProjectPage('404', context, undefined)
}

export async function generateAssetsListing(context: BuildContext): Promise<Record<string, string>> {
  const pages: Record<string, string> = {}

  // For each talk, generate all the slideset
  const talks = context.extensions.freya.talks as Set<string>
  const total = talks.size
  const totalPadded = total.toString()
  let i = 0
  const padding = totalPadded.length

  for (const id of talks) {
    i++
    const startTime = process.hrtime.bigint()
    const talk = await getTalk(id)
    const theme = await getTheme(talk.config.theme)

    const [commonImages, themeImages, talkImages] = await listThemeAndTalkImages(talk.config.theme, id)

    pages[id] = await renderProjectPage('assets', context, { theme, talk, commonImages, themeImages, talkImages })

    const progress = `[${i.toString().padStart(padding, '0')}/${totalPadded}]`
    context.logger.info(`${progress} Generated assets listing for slideset ${id} in ${elapsed(startTime)} ms.`)
  }

  return pages
}

export async function generateSlideset(context: BuildContext, theme: Theme, talk: Talk): Promise<string> {
  const [, pusher] = await resolvePusher()
  const clientContext = await prepareClientContext(context, theme, talk)
  const { images, commonImages, themeImages, talkImages, resolveImage } = collectTalkImages(clientContext)
  const layouts: Record<string, string> = {}

  // Render the slides
  for (let i = 0; i < talk.slides.length; i++) {
    const slide = talk.slides[i]

    // Render the slide on the server to add the required classes
    const layoutPath = resolve(
      rootDir,
      'src/themes',
      talk.config.theme,
      'layouts',
      (slide.layout ?? 'default') + '.tsx'
    )

    const { default: layout }: { default: SlideRenderer } = await import(layoutPath)
    layouts[slide.layout ?? 'default'] = layoutPath

    render(
      SlideComponent({
        context: clientContext,
        layout,
        slide,
        index: i + 1,
        resolveImage,
        resolveSVG: resolveSVG.bind(null, clientContext.assets.svgsDefinitions, clientContext.assets.svgs),
        parseContent: parseContent.bind(null, clientContext.assets.content)
      })
    )

    /*
      When on the second slide (so presenter will eventually show prev and next),
      render the hidden UI elements to preload their classes.
    */
    if (i === 1) {
      render(
        Widgets({
          context: clientContext,
          layout,
          slide,
          index: i + 1,
          resolveImage,
          resolveSVG: resolveSVG.bind(null, clientContext.assets.svgsDefinitions, clientContext.assets.svgs),
          parseContent: parseContent.bind(null, clientContext.assets.content)
        })
      )
    }

    if (slide.notes) {
      parseContent(clientContext.assets.content, slide.notes)
    }
  }

  if (talk.slides.length) {
    const loadingLayout = theme.layouts?.loading ?? talk.slides[0].layout ?? 'default'
    const layoutPath = resolve(rootDir, 'src/themes', theme.id, 'layouts', loadingLayout + '.tsx')
    const { default: layout }: { default: SlideRenderer } = await import(layoutPath)
    layouts[loadingLayout] = layoutPath

    // Collect the loading layout's styles and assets even when no slide uses it directly.
    render(
      SlideComponent({
        context: { ...clientContext, loaded: false, loadingProgress: 0 },
        layout,
        slide: talk.slides[0],
        index: 1,
        resolveImage,
        resolveSVG: resolveSVG.bind(null, clientContext.assets.svgsDefinitions, clientContext.assets.svgs),
        parseContent: parseContent.bind(null, clientContext.assets.content)
      })
    )
  }

  context.extensions.freya.talkImages ??= new Map<string, Set<string>>()
  context.extensions.freya.talkImages.set(talk.id, images)

  for (const image of images) {
    context.extensions.freya.images.add(image)
  }

  // Do not propagate the server data to the client
  clientContext.serverData = undefined

  // Render the page
  const html = render(
    page({
      talk,
      theme,
      commonImages,
      themeImages,
      talkImages,
      js: [await generateApplicationScript(context, clientContext, layouts), pusher].join('\n;\n'),
      fontUrls: context.extensions.freya.fonts.urls,
      title: talk.document.title,
      body: undefined,
      bodyClassName: cleanCssClasses('freya@root', 'freya@loading'),
      messageClassName: cleanCssClasses('text')
    })
  )

  return html
}

export async function generateAllSlidesets(context: BuildContext): Promise<Record<string, string>> {
  const slidesets: Record<string, string> = {}
  const resolvedTalks: Record<string, Talk> = {}

  // For each talk, generate all the slideset
  const talks = context.extensions.freya.talks as Set<string>
  const total = talks.size
  const totalPadded = total.toString()
  let i = 0
  const padding = totalPadded.length
  for (const id of talks) {
    i++
    const startTime = process.hrtime.bigint()
    const talk = await getTalk(id)
    const theme = await getTheme(talk.config.theme)

    resolvedTalks[id] = talk
    slidesets[id] = await generateSlideset(context, theme, talk)

    const progress = `[${i.toString().padStart(padding, '0')}/${totalPadded}]`
    context.logger.info(`${progress} Generated slideset ${id} in ${elapsed(startTime)} ms.`)
  }

  // Generate the index file
  slidesets.index = await renderProjectPage('index', context, {
    talks: resolvedTalks,
    common: await getCommon(),
    script: [
      `globalThis.__freyaSiteVersion = ${JSON.stringify(context.version)}`,
      isServiceWorkerEnabled(context) ? serviceWorkerRegistration('/sw.js') : ''
    ].join('\n;\n')
  })

  return slidesets
}
