export interface DomPolicy {
  readonly tags: ReadonlySet<string>;
  readonly attributes: ReadonlySet<string>;
}

/** Exactly what the Markdown renderer can produce, plus its wrapper div. Nothing else. */
export const MARKDOWN_DOM_POLICY: DomPolicy = {
  tags: new Set([
    "p",
    "br",
    "strong",
    "em",
    "code",
    "pre",
    "blockquote",
    "ul",
    "ol",
    "li",
    "a",
    "hr",
    "h3",
    "h4",
    "h5",
    "h6",
    "div",
  ]),
  attributes: new Set([
    "href",
    "rel",
    "target",
    "title",
    "start",
    "data-language",
    "class",
    "tabindex",
    "aria-label",
    "referrerpolicy",
  ]),
};

/** For tests of the app's own UI, which also uses spans and ARIA roles. Still no media or scripts. */
export const UI_DOM_POLICY: DomPolicy = {
  tags: new Set([...MARKDOWN_DOM_POLICY.tags, "span", "bdi"]),
  attributes: new Set([...MARKDOWN_DOM_POLICY.attributes, "role"]),
};

const ALLOWED_URL_PROTOCOLS: ReadonlySet<string> = new Set(["http:", "https:", "mailto:"]);

function describeElement(element: Element): string {
  return `<${element.tagName.toLowerCase()}>`;
}

function violationsOf(element: Element, policy: DomPolicy): string[] {
  const found: string[] = [];
  const tag = element.tagName.toLowerCase();
  if (!policy.tags.has(tag)) found.push(`tag ${describeElement(element)} is not allowed`);

  for (const attribute of Array.from(element.attributes)) {
    const name = attribute.name.toLowerCase();
    if (name.startsWith("on")) {
      found.push(`${describeElement(element)} has event handler attribute "${name}"`);
    } else if (!policy.attributes.has(name)) {
      found.push(`${describeElement(element)} has attribute "${name}" which is not allowed`);
    }
  }

  const href = element.getAttribute("href");
  if (href !== null && !hasAllowedProtocol(href)) {
    found.push(`${describeElement(element)} has a href with a disallowed scheme`);
  }
  return found;
}

function hasAllowedProtocol(href: string): boolean {
  try {
    return ALLOWED_URL_PROTOCOLS.has(new URL(href).protocol);
  } catch {
    // Relative or malformed: a link in model output must be absolute.
    return false;
  }
}

/**
 * Fails the test when `root` or any descendant uses a tag, attribute or URL outside the policy.
 * The default is the strict Markdown policy: pass `UI_DOM_POLICY` to inspect app UI.
 */
export function assertSafeDom(root: Element, policy: DomPolicy = MARKDOWN_DOM_POLICY): void {
  const elements = [root, ...Array.from(root.querySelectorAll("*"))];
  const violations = elements.flatMap((element) => violationsOf(element, policy));
  if (violations.length > 0) {
    throw new Error(`Unsafe DOM:\n${violations.join("\n")}`);
  }
}
