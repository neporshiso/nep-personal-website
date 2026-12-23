// keystatic.config.ts
// Schema must stay in sync with keystatic.config.ts / src/content.config.ts
// Source: https://keystatic.com/docs/installation-astro + https://keystatic.com/docs/collections
import { config, fields, collection, singleton } from '@keystatic/core';

// Keystatic commits to `main`, so anything this form accepts must also satisfy
// src/content.config.ts or the deploy fails. src/lib/keystatic.test.ts checks that.

// fields.url() accepts `example.com`, which z.string().url() rejects.
const webUrl = (label: string, { isRequired = true } = {}) =>
  fields.text({
    label,
    validation: {
      isRequired,
      pattern: {
        regex: isRequired ? /^https?:\/\/\S+$/ : /^(https?:\/\/\S+)?$/,
        message: `${label} must start with https://`,
      },
    },
  });

// Images inserted into a body. The path is relative to the .mdoc file. Filenames
// lose their spaces because Astro cannot resolve the encoded form (%20).
const bodyImages = (directory: string) => ({
  image: {
    directory: `src/assets/images/${directory}`,
    publicPath: `../../assets/images/${directory}/`,
    transformFilename: (name: string) => name.toLowerCase().replace(/[^a-z0-9.]+/g, '-'),
  },
});

export default config({
  storage: {
    kind: process.env.NODE_ENV === 'development' ? 'local' : 'github',
    repo: 'neporshiso/nep-personal-website',
  },

  collections: {
    projects: collection({
      label: 'Projects',
      slugField: 'title',
      path: 'src/content/projects/*',
      schema: {
        title: fields.slug({ name: { label: 'Title' } }),
        description: fields.text({ label: 'Description', multiline: true, validation: { isRequired: false } }),
        techStack: fields.array(
          fields.text({ label: 'Technology', validation: { isRequired: true } }),
          { label: 'Tech Stack', itemLabel: (props) => props.value }
        ),
        media: fields.text({ label: 'Media path (e.g. /assets/projects/hero.mp4)', validation: { isRequired: false } }),
        links: fields.array(
          fields.object({
            label: fields.text({ label: 'Label', validation: { isRequired: true } }),
            url: webUrl('URL'),
          }),
          { label: 'Links', itemLabel: (props) => props.fields.label.value }
        ),
        year: fields.integer({ label: 'Year', validation: { isRequired: true } }),
      },
    }),

    posts: collection({
      label: 'Blog Posts',
      slugField: 'title',
      path: 'src/content/posts/*',
      format: { contentField: 'body' },
      schema: {
        title: fields.slug({ name: { label: 'Title' } }),
        body: fields.markdoc({ label: 'Body', options: bodyImages('posts') }),
        tags: fields.array(
          fields.text({ label: 'Tag', validation: { isRequired: true } }),
          { label: 'Tags', itemLabel: (props) => props.value }
        ),
        coverImage: fields.image({
          label: 'Cover Image',
          directory: 'src/assets/images/posts',
          publicPath: '@assets/images/posts/',
        }),
        draft: fields.checkbox({ label: 'Draft', defaultValue: false }),
        excerpt: fields.text({ label: 'Excerpt', multiline: true }),
        publishedDate: fields.date({ label: 'Published Date', validation: { isRequired: true } }),
      },
    }),

    podcasts: collection({
      label: 'Podcasts',
      slugField: 'name',
      path: 'src/content/podcasts/*',
      schema: {
        name: fields.slug({ name: { label: 'Name' } }),
        link: webUrl('Link'),
        coverImage: fields.image({
          label: 'Cover Image',
          directory: 'src/assets/podcasts',
          publicPath: '../../assets/podcasts/',
        }),
        category: fields.text({ label: 'Category' }),
      },
    }),

    books: collection({
      label: 'Books',
      slugField: 'title',
      path: 'src/content/books/*',
      schema: {
        title: fields.slug({ name: { label: 'Title' } }),
        author: fields.text({ label: 'Author', validation: { isRequired: true } }),
        coverImage: fields.image({
          label: 'Cover Image',
          directory: 'src/assets/books',
          publicPath: '../../assets/books/',
        }),
        status: fields.select({
          label: 'Status',
          options: [
            { label: 'Reading', value: 'reading' },
            { label: 'Read', value: 'read' },
            { label: 'Want to Read', value: 'want-to-read' },
          ],
          defaultValue: 'want-to-read',
        }),
        note: fields.text({ label: 'Note', multiline: true }),
      },
    }),
  },

  singletons: {
    bio: singleton({
      label: 'Bio',
      path: 'src/content/bio/',
      format: { contentField: 'body' },
      schema: {
        body: fields.markdoc({ label: 'Bio Content', options: bodyImages('bio') }),
      },
    }),
    social: singleton({
      label: 'Social & Contact',
      path: 'src/content/social/',
      format: { data: 'yaml' },
      schema: {
        email: fields.text({ label: 'Email address' }),
        github: webUrl('GitHub URL', { isRequired: false }),
        linkedin: webUrl('LinkedIn URL', { isRequired: false }),
        links: fields.array(
          fields.object({
            label: fields.text({ label: 'Label', validation: { isRequired: true } }),
            url: webUrl('URL'),
          }),
          { label: 'Additional links', itemLabel: (props) => props.fields.label.value }
        ),
      },
    }),
  },
});
