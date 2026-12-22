// Matches wrangler.jsonc's "Text" module rule for **/*.html: at build time
// the Worker bundler inlines the file's contents as a plain string import.
declare module "*.html" {
  const content: string;
  export default content;
}
