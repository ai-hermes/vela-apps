export const DOCS_MEDIA_TYPE = 'application/vnd.vela.open-artifacts.docs.v1+zip';

export const MARKDOWN_MEDIA_TYPE = 'text/markdown';

export function isDocsEditable(mediaType: string | undefined): boolean {
  return mediaType === DOCS_MEDIA_TYPE || isDocsMarkdown(mediaType);
}

export function isDocsMarkdown(mediaType: string | undefined): boolean {
  return mediaType?.split(';', 1)[0]?.trim().toLowerCase() === MARKDOWN_MEDIA_TYPE;
}
