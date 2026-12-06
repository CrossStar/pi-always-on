// OPC 包（Office 文件的外壳）：[Content_Types].xml、_rels/.rels、docProps/core.xml 与 app.xml，再加上各格式自己的部件。

import { esc, XML_HEAD } from './xml.ts';
import { zip } from './zip.ts';

export const NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
export const NS_PKG_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const REL_OFFICE_DOC = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument';
const REL_CORE = 'http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties';
const REL_APP = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties';

export interface Part {
  /** 包内路径，不带开头的 /。 */
  name: string;
  /** 内容类型（Override）；.rels 与 .xml 默认类型不用给。 */
  type?: string;
  xml: string;
}

export interface Rel {
  id: string;
  type: string;
  target: string;
  external?: boolean;
}

/** 关系部件（.rels）的 XML。 */
export function relsXml(rels: readonly Rel[]): string {
  const items = rels.map((r) => `<Relationship Id="${esc(r.id)}" Type="${esc(r.type)}" Target="${esc(r.target)}"${r.external === true ? ' TargetMode="External"' : ''}/>`).join('');
  return `${XML_HEAD}<Relationships xmlns="${NS_PKG_REL}">${items}</Relationships>`;
}

/** W3CDTF 时间（不带毫秒）。 */
function w3c(d: Date): string {
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** 打包：主部件（officeDocument 关系的目标）+ 其余部件；自动加上内容类型、根关系与文档属性。 */
export function opcPackage(opts: { title: string; app: string; main: string; parts: readonly Part[]; when?: Date }): Buffer {
  const when = opts.when ?? new Date();
  const core: Part = {
    name: 'docProps/core.xml',
    type: 'application/vnd.openxmlformats-package.core-properties+xml',
    xml:
      `${XML_HEAD}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" ` +
      `xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">` +
      `<dc:title>${esc(opts.title)}</dc:title><dc:creator>pi-always-on</dc:creator><cp:lastModifiedBy>pi-always-on</cp:lastModifiedBy>` +
      `<dcterms:created xsi:type="dcterms:W3CDTF">${w3c(when)}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${w3c(when)}</dcterms:modified></cp:coreProperties>`,
  };
  const app: Part = {
    name: 'docProps/app.xml',
    type: 'application/vnd.openxmlformats-officedocument.extended-properties+xml',
    xml: `${XML_HEAD}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><Application>${esc(opts.app)}</Application></Properties>`,
  };
  const all = [...opts.parts, core, app];
  const overrides = all.filter((p) => p.type !== undefined).map((p) => `<Override PartName="/${esc(p.name)}" ContentType="${esc(p.type!)}"/>`);
  const types =
    `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
    `${overrides.join('')}</Types>`;
  const rootRels = relsXml([
    { id: 'rId1', type: REL_OFFICE_DOC, target: opts.main },
    { id: 'rId2', type: REL_CORE, target: 'docProps/core.xml' },
    { id: 'rId3', type: REL_APP, target: 'docProps/app.xml' },
  ]);
  return zip(
    [{ name: '[Content_Types].xml', data: types }, { name: '_rels/.rels', data: rootRels }, ...all.map((p) => ({ name: p.name, data: p.xml }))],
    when,
  );
}
