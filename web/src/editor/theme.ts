import { HighlightStyle } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';

/**
 * Syntax colours as classes, so editor.css maps them onto the site's tokens (--tok-*) and both
 * schemes follow light-dark(). Code tokens mirror the site's Shiki css-variables theme:
 * keyword/function/constant → --tok-key, strings → --tok-str, comments → --tok-com (italic),
 * punctuation → --tok-punct, everything else stays --text.
 */
export const editorHighlightStyle = HighlightStyle.define([
  // Code inside fences (nested languages) and HTML.
  {
    tag: [
      t.keyword,
      t.controlKeyword,
      t.operatorKeyword,
      t.definitionKeyword,
      t.moduleKeyword,
      t.modifier,
      t.bool,
      t.null,
      t.atom,
      t.number,
      t.integer,
      t.float,
      t.function(t.variableName),
      t.function(t.propertyName),
      t.function(t.definition(t.variableName)),
      t.typeName,
      t.className,
      t.namespace,
      t.tagName,
      t.self,
      t.constant(t.variableName),
      t.standard(t.variableName),
      t.special(t.variableName),
    ],
    class: 'tok-key',
  },
  { tag: [t.string, t.special(t.string), t.regexp, t.attributeValue, t.character, t.docString], class: 'tok-str' },
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], class: 'tok-com' },
  {
    tag: [t.punctuation, t.separator, t.bracket, t.angleBracket, t.squareBracket, t.paren, t.brace, t.operator, t.derefOperator],
    class: 'tok-pun',
  },
  { tag: t.invalid, class: 'tok-invalid' },

  // Markdown structure (lang-markdown's tags). Live mode hides or restyles most of these with
  // decorations; source mode relies on them alone.
  { tag: t.heading, class: 'md-heading' },
  { tag: t.emphasis, class: 'md-em' },
  { tag: t.strong, class: 'md-strong' },
  { tag: t.strikethrough, class: 'md-strike' },
  { tag: t.link, class: 'md-link' },
  { tag: t.url, class: 'md-url' },
  { tag: t.processingInstruction, class: 'md-mark' },
  { tag: t.monospace, class: 'md-mono' },
  { tag: t.quote, class: 'md-quote' },
  { tag: t.labelName, class: 'md-label' },
  { tag: t.contentSeparator, class: 'md-mark' },
  { tag: t.meta, class: 'md-meta' },
]);
