/** A link into a project page. Pages resolve `:project_id` by the project's slug (`project.project_id`), never its row id; `rest` starts with `/`. */
export const project_path = (slug: string, rest: string): string => `/project/${encodeURIComponent(slug)}${rest}`;
