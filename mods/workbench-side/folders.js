import { setShared, shared } from "herdr";

// Own folders for the spaces list: { list: [{id, name}], assign: {spaceId: folderId}, folded: [folderId] }.
const KEY = "workbench.folders";

export function readFolders() {
  const v = shared(KEY);
  if (!v || !Array.isArray(v.list)) return { list: [], assign: {}, folded: [] };
  return { list: v.list, assign: v.assign ?? {}, folded: v.folded ?? [] };
}

const write = f => setShared(KEY, f);

export function addFolder(name, spaceId) {
  const clean = (name ?? "").trim();
  if (!clean) return;
  const f = readFolders();
  const id = `f${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  write({ ...f, list: [...f.list, { id, name: clean }], assign: spaceId ? { ...f.assign, [spaceId]: id } : f.assign });
}

export function renameFolder(id, name) {
  const clean = (name ?? "").trim();
  if (!clean) return;
  const f = readFolders();
  write({ ...f, list: f.list.map(x => x.id === id ? { ...x, name: clean } : x) });
}

export function deleteFolder(id) {
  const f = readFolders();
  write({
    list: f.list.filter(x => x.id !== id),
    assign: Object.fromEntries(Object.entries(f.assign).filter(([, v]) => v !== id)),
    folded: f.folded.filter(x => x !== id),
  });
}

export function moveSpace(spaceId, folderId) {
  const f = readFolders();
  const assign = { ...f.assign };
  if (folderId) assign[spaceId] = folderId;
  else delete assign[spaceId];
  write({ ...f, assign });
}

export function toggleFolded(id) {
  const f = readFolders();
  write({ ...f, folded: f.folded.includes(id) ? f.folded.filter(x => x !== id) : [...f.folded, id] });
}
