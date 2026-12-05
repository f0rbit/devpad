const SLUG_FALLBACK = "project";

const slugify = (value: string): string => {
	const slug = value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return slug === "" ? SLUG_FALLBACK : slug;
};

export { slugify };
