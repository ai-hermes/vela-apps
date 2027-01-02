export const DOCS_MEDIA_TYPE = 'application/vnd.vela.open-artifacts.docs.v1+zip';
export const SLIDES_MEDIA_TYPE = 'application/vnd.vela.open-artifacts.slides.v1+zip';
export const SHEETS_MEDIA_TYPE = 'application/vnd.vela.open-artifacts.sheets.v1+zip';

export const MARKDOWN_MEDIA_TYPE = 'text/markdown';

/** The Open Artifacts types Studio opens an editor for. */
export type EditableType = 'docs' | 'slides' | 'sheets';

export const EDITABLE_LABEL: Record<EditableType, string> = {
  docs: '编辑文档',
  slides: '编辑幻灯片',
  sheets: '编辑表格',
};

/** The type a published artifact opens as, or null when Studio cannot edit it. */
export function editableTypeOf(mediaType: string | undefined): EditableType | null {
  const type = mediaType?.split(';', 1)[0]?.trim().toLowerCase();
  if (type === DOCS_MEDIA_TYPE) return 'docs';
  if (type === SLIDES_MEDIA_TYPE) return 'slides';
  if (type === SHEETS_MEDIA_TYPE) return 'sheets';
  return isDocsMarkdown(mediaType) ? 'docs' : null;
}

export function isEditable(mediaType: string | undefined): boolean {
  return editableTypeOf(mediaType) !== null;
}

export function isDocsMarkdown(mediaType: string | undefined): boolean {
  return mediaType?.split(';', 1)[0]?.trim().toLowerCase() === MARKDOWN_MEDIA_TYPE;
}
