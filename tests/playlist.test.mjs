import test from "node:test";
import assert from "node:assert/strict";
import {
  PLAYLIST_STATE_VERSION,
  addItemToState,
  completeItemInState,
  createEmptyPlaylistState,
  deletePlaylistFromState,
  findMemberships,
  getPlaylistProgress,
  nextItemInPlaylist,
  parseBilibiliVideoUrl,
  previousItemInPlaylist,
  removeItemFromState,
  renamePlaylistInState,
  reorderPlaylistItems,
  buildVideoUrl,
  itemKey,
} from "../src/shared/playlist.js";

function item(bvid, page = 1, title = bvid) {
  return {
    id: `it_${bvid}_${page}`,
    bvid,
    page,
    title,
    duration: 100,
    url: buildVideoUrl(bvid, page),
  };
}

function seededState() {
  return {
    version: PLAYLIST_STATE_VERSION,
    playlists: [
      {
        id: "pl_a",
        name: "默认",
        createdAt: 1,
        updatedAt: 1,
        items: [item("BV1a", 1), item("BV1b", 1), item("BV1c", 1)],
      },
      {
        id: "pl_b",
        name: "学习",
        createdAt: 1,
        updatedAt: 1,
        items: [item("BV1a", 1), item("BV1d", 2)],
      },
    ],
    lastPlaylistId: "pl_a",
  };
}

test("parseBilibiliVideoUrl handles common Bilibili URLs", () => {
  assert.deepEqual(parseBilibiliVideoUrl("https://www.bilibili.com/video/BV1xx411c7mD/"), {
    bvid: "BV1xx411c7mD",
    page: 1,
    url: "https://www.bilibili.com/video/BV1xx411c7mD/?p=1",
  });
  assert.equal(parseBilibiliVideoUrl("//www.bilibili.com/video/BV1xx411c7mD?p=3").page, 3);
  assert.equal(parseBilibiliVideoUrl("https://www.bilibili.com/video/BV1xx411c7mD/?p=abc").page, 1);
  assert.equal(parseBilibiliVideoUrl("https://space.bilibili.com/123"), null);
  assert.equal(parseBilibiliVideoUrl("https://example.com/video/BV1xx411c7mD"), null);
  assert.equal(parseBilibiliVideoUrl(""), null);
});

test("addItemToState creates a playlist with the first item and dedupes", () => {
  const empty = createEmptyPlaylistState();
  const created = addItemToState(empty, {
    newPlaylistName: "默认",
    item: item("BV1a", 1, "第一个"),
    now: 100,
    id: "pl_new",
  });
  assert.equal(created.ok, true);
  assert.equal(created.state.playlists.length, 1);
  assert.equal(created.state.playlists[0].name, "默认");
  assert.equal(created.state.playlists[0].items.length, 1);
  assert.equal(created.state.lastPlaylistId, "pl_new");

  const duplicate = addItemToState(created.state, {
    playlistId: "pl_new",
    item: item("BV1a", 1),
  });
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.state.playlists[0].items.length, 1);

  const renamed = renamePlaylistInState(created.state, "pl_new", "   ");
  assert.equal(renamed.ok, false);
  const sameName = renamePlaylistInState(created.state, "pl_new", "默认");
  assert.equal(sameName.ok, true);
});

test("addItemToState rejects empty lists and duplicate names", () => {
  const state = seededState();
  const bad = addItemToState(state, { newPlaylistName: "  ", item: item("BV1z") });
  assert.equal(bad.ok, false);
  const duplicate = addItemToState(state, {
    newPlaylistName: "默认",
    item: item("BV1z"),
  });
  assert.equal(duplicate.ok, false);
  assert.match(duplicate.error, /同名/);
});

test("findMemberships finds videos across multiple lists", () => {
  const state = seededState();
  const matches = findMemberships(state, "BV1a", 1);
  assert.equal(matches.length, 2);
  assert.deepEqual(
    matches.map((match) => match.playlist.id),
    ["pl_a", "pl_b"],
  );
  assert.equal(itemKey("BV1a", 1), "BV1a:1");
});

test("removeItemFromState deletes the playlist when the last item is removed", () => {
  const state = seededState();
  const afterOne = removeItemFromState(state, "pl_b", "it_BV1a_1", 200);
  assert.equal(afterOne.ok, true);
  assert.equal(afterOne.playlistDeleted, false);
  assert.equal(afterOne.state.playlists.find((p) => p.id === "pl_b").items.length, 1);

  const last = removeItemFromState(afterOne.state, "pl_b", "it_BV1d_2", 201);
  assert.equal(last.ok, true);
  assert.equal(last.playlistDeleted, true);
  assert.equal(last.state.playlists.some((p) => p.id === "pl_b"), false);
  assert.equal(last.state.playlists.length, 1);
});

test("reorderPlaylistItems validates the id set", () => {
  const state = seededState();
  const playlist = state.playlists[0];
  const ids = playlist.items.map((entry) => entry.id).reverse();
  const result = reorderPlaylistItems(state, playlist.id, ids);
  assert.equal(result.ok, true);
  assert.deepEqual(
    result.playlist.items.map((entry) => entry.id),
    ids,
  );
  assert.equal(reorderPlaylistItems(state, playlist.id, ["it_BV1a_1"]).ok, false);
});

test("next/previous helpers do not wrap", () => {
  const playlist = seededState().playlists[0];
  assert.equal(nextItemInPlaylist(playlist, "it_BV1a_1").id, "it_BV1b_1");
  assert.equal(nextItemInPlaylist(playlist, "it_BV1c_1"), null);
  assert.equal(previousItemInPlaylist(playlist, "it_BV1b_1").id, "it_BV1a_1");
  assert.equal(previousItemInPlaylist(playlist, "it_BV1a_1"), null);

  const progress = getPlaylistProgress(playlist, "it_BV1b_1");
  assert.deepEqual(progress, { index: 1, total: 3, hasPrevious: true, hasNext: true });
});

test("completeItemInState removes the item and returns the next remaining item", () => {
  const state = seededState();
  const completed = completeItemInState(state, "pl_a", "it_BV1b_1", 300);
  assert.equal(completed.completed, true);
  assert.equal(completed.playlistDeleted, false);
  assert.equal(completed.nextItem.id, "it_BV1c_1");
  assert.equal(completed.remaining, 2);
  assert.equal(completed.state.playlists[0].items.length, 2);
});
