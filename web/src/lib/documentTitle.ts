/**
 * The browser tab title, composed from two independent inputs so neither
 * overwrites the other:
 *
 *   - the current page label (set by AppShell on route change), and
 *   - the per-customer project name (set by useAppInfo when /api/app-info loads).
 *
 * Format: "<page> · <project> · EntraShift". The project part is dropped when it
 * is just the product name, and the page part when there is none (sign-in).
 * Page labels come first so many open tabs stay distinguishable.
 */

let page: string | null = null;
let project: { projectName: string; product: string } = {
  projectName: 'EntraShift',
  product: 'EntraShift',
};

export function composeTitle(
  pageLabel: string | null,
  projectName: string,
  product: string,
): string {
  const parts: string[] = [];
  if (pageLabel) parts.push(pageLabel);
  if (projectName && projectName !== product) parts.push(projectName);
  parts.push(product);
  return parts.join(' · ');
}

function apply(): void {
  document.title = composeTitle(page, project.projectName, project.product);
}

export function setPageTitle(label: string | null): void {
  page = label;
  apply();
}

export function setProjectTitle(info: { projectName: string; product: string }): void {
  project = info;
  apply();
}
