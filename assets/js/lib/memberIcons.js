const paths = {
  account: '<circle cx="12" cy="8" r="3"/><path d="M5 20v-1a7 7 0 0 1 14 0v1"/>',
  security: '<path d="m12 3 7 3v5c0 4.5-3 7.6-7 10-4-2.4-7-5.5-7-10V6l7-3Z"/><path d="m9 12 2 2 4-4"/>',
  edit: '<path d="m14 5 5 5M4 20l5-1L20 8a2 2 0 0 0-5-5L4 14l-1 6Z"/>',
  preview: '<path d="M2 12s3.6-6 10-6 10 6 10 6-3.6 6-10 6S2 12 2 12Z"/><circle cx="12" cy="12" r="2.5"/>',
  inbox: '<path d="M4 5h16l2 10v4H2v-4L4 5Zm-2 10h6l2 2h4l2-2h6"/>',
  workspace: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 9h18m-12 0v10"/>',
  leave: '<path d="M13 5H5v14h8m-3-7h11m-4-4 4 4-4 4"/>',
  arrow: '<path d="m9 5 7 7-7 7"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  more: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
  report: '<path d="M5 21V4m0 1c4-4 9 4 14 0v10c-5 4-10-4-14 0"/>',
  block: '<circle cx="12" cy="12" r="8"/><path d="m6.5 6.5 11 11"/>',
  photo: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8" cy="9" r="1.5"/><path d="m4 17 4-4 3 3 4-5 5 6"/>',
  mention: '<circle cx="12" cy="12" r="3"/><path d="M15 12v1a2 2 0 0 0 4 0v-1a7 7 0 1 0-4 6.3"/>',
  comment: '<path d="M20 11a8 8 0 0 1-8 8 8.1 8.1 0 0 1-3-.6L4 20l1.3-4.2A8 8 0 1 1 20 11Z"/><path d="M9 10h6m-6 3h4"/>',
  bell: '<path d="M18 8a6 6 0 0 0-12 0v4c0 2-1 3-2 4h16c-1-1-2-2-2-4V8M10 20h4"/>',
  refresh: '<path d="M19 8a8 8 0 1 0 1 7m-1-7V3m0 5h-5"/>',
};

export function memberIcon(name) {
  return `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name]}</svg>`;
}
