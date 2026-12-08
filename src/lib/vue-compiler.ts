import crypto from 'crypto';
import { transform } from 'sucrase';
import {
  compileScript,
  compileStyle,
  compileTemplate,
  parse,
} from '@vue/compiler-sfc';
import { cssToJsModule, rewriteCssAssets, rewriteImports } from './hosting-runtime.ts';

export function compileVueSfc(
  filePath: string,
  source: string,
  basePath: string,
  fileSet: Set<string>,
  aliases: Record<string, string>,
): string {
  const id = crypto.createHash('sha1').update(filePath).digest('hex').slice(0, 8);
  const { descriptor, errors } = parse(source, { filename: filePath });

  if (errors.length > 0) {
    const msg = errors.map((e) => e.message).join('\n');
    throw new Error(`Erro ao analisar ${filePath}: ${msg}`);
  }

  const hasScoped = descriptor.styles.some((s) => Boolean(s.scoped));
  let scriptCode = 'const __sfc__ = {};';
  let bindingMetadata: Record<string, unknown> | undefined;

  if (descriptor.script || descriptor.scriptSetup) {
    const compiled = compileScript(descriptor, {
      id,
      inlineTemplate: false,
      genDefaultAs: '__sfc__',
    });
    bindingMetadata = compiled.bindings as Record<string, unknown> | undefined;
    const isTs =
      descriptor.scriptSetup?.lang === 'ts' ||
      descriptor.scriptSetup?.lang === 'tsx' ||
      descriptor.script?.lang === 'ts' ||
      descriptor.script?.lang === 'tsx';
    let code = compiled.content;
    if (isTs) {
      code = transform(code, {
        transforms: ['typescript'],
        disableESTransforms: true,
      }).code;
    }
    scriptCode = code;
  }

  let renderCode = '';
  if (descriptor.template) {
    const tpl = compileTemplate({
      source: descriptor.template.content,
      filename: filePath,
      id,
      scoped: hasScoped,
      compilerOptions: {
        scopeId: hasScoped ? `data-v-${id}` : undefined,
        bindingMetadata: bindingMetadata as never,
      },
    });
    if (tpl.errors.length > 0) {
      throw new Error(`Erro no template de ${filePath}: ${tpl.errors.map(String).join('\n')}`);
    }
    renderCode = tpl.code.replace(/\bexport\s+function\s+render\b/, 'function __gitxRender');
  }

  const styleModules: string[] = [];
  descriptor.styles.forEach((styleBlock, idx) => {
    const styled = compileStyle({
      source: styleBlock.content,
      filename: filePath,
      id: `data-v-${id}`,
      scoped: Boolean(styleBlock.scoped),
    });
    const css = rewriteCssAssets(styled.code, filePath, basePath);
    styleModules.push(cssToJsModule(css, `${filePath}#style-${idx}`));
  });

  const normalizedBase = basePath.endsWith('/') ? basePath : basePath + '/';
  const envShim = `const __gitxEnv = { MODE: "production", DEV: false, PROD: true, SSR: false, BASE_URL: ${JSON.stringify(normalizedBase)} };\n`;

  const combined = [
    envShim,
    scriptCode.replace(/\bimport\.meta\.env\b/g, '__gitxEnv'),
    renderCode,
    descriptor.template ? '__sfc__.render = __gitxRender;' : '',
    hasScoped ? `__sfc__.__scopeId = ${JSON.stringify(`data-v-${id}`)};` : '',
    ...styleModules.map((m) => m.replace(/export default .*?;/s, '')),
    'export default __sfc__;',
  ]
    .filter(Boolean)
    .join('\n');

  return rewriteImports(combined, filePath, basePath, fileSet, aliases);
}
