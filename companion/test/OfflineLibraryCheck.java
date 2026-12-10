package app.neoread.companion;

import java.io.ByteArrayInputStream;
import java.io.EOFException;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.net.SocketException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Arrays;
import java.util.HashMap;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import org.json.JSONArray;
import org.json.JSONObject;

/** JDK 17+, with an org.json jar on the classpath. No Android state or network needed. */
public final class OfflineLibraryCheck {
    private static final String A = "1".repeat(32), B = "2".repeat(32), C = "3".repeat(32), D = "4".repeat(32);
    private static final String LIB = "a".repeat(32), OTHER_LIB = "b".repeat(32);
    private static final OfflineLibrary.Owner PHONE = new OfflineLibrary.Owner("b".repeat(64), "c".repeat(64));
    private static final OfflineLibrary.Owner RESCAN = new OfflineLibrary.Owner(PHONE.peer(), "d".repeat(64));
    private static final OfflineLibrary.Owner OTHER = new OfflineLibrary.Owner("e".repeat(64), "f".repeat(64));
    private static final Map<String, byte[]> CONTENT = new HashMap<>();
    private static final OfflineLibrary.Progress SILENT = (done, bytes, files, total) -> {};
    private record Paper(String id, String title, String pdf, String note, String image) {}

    private static JSONObject asset(String text) throws Exception {
        byte[] data = text.getBytes(StandardCharsets.UTF_8);
        String hash = OfflineLibrary.hex(OfflineLibrary.digest().digest(data));
        CONTENT.put(hash, data);
        return new JSONObject().put("hash", hash).put("bytes", data.length);
    }

    private static OfflineLibrary.Manifest manifest(String library, String category, Paper... papers) throws Exception {
        JSONArray entries = new JSONArray(), metadata = new JSONArray();
        for (Paper p : papers) {
            metadata.put(new JSONObject().put("id", p.id).put("title", p.title));
            JSONArray images = new JSONArray();
            if (p.image != null) images.put(asset(p.image).put("id", "p1-b1"));
            entries.put(new JSONObject().put("id", p.id).put("pdf", asset(p.pdf)).put("images", images)
                    .put("reading", asset(new JSONObject().put("note", p.note).put("blocks", new JSONArray()).toString())));
        }
        return new OfflineLibrary.Manifest(new JSONObject().put("version", 1).put("libraryId", library)
                .put("papers", metadata).put("entries", entries).put("includeChildren", true)
                .put("categories", new JSONArray().put(category)).toString().getBytes(StandardCharsets.UTF_8));
    }

    private static void deliver(OfflineLibrary.Asset asset, OfflineLibrary.Receiver receiver) throws IOException {
        int offset = Math.toIntExact(receiver.offset());
        byte[] data = CONTENT.get(asset.hash());
        receiver.save(offset, new ByteArrayInputStream(data, offset, data.length - offset));
    }

    private static void expect(boolean answer, String message) {
        if (!answer) throw new AssertionError(message);
    }

    private static String read(OfflineLibrary store, OfflineLibrary.Owner owner, OfflineLibrary.Manifest snapshot,
                              String id, String image, boolean pdf) throws IOException {
        try (InputStream input = store.open(owner, snapshot.revision, id, image, pdf)) {
            return input == null ? null : new String(input.readAllBytes(), StandardCharsets.UTF_8);
        }
    }

    public static void main(String[] args) throws Exception {
        File root = Files.createTempDirectory("neoread-shelf-check-").resolve("private").toFile();
        try {
            if (args.length == 1 && args[0].equals("--slow-link")) slowLink(root);
            else {
                run(root);
                resume(root);
                System.out.println("PASS: atomic shelf, delta, range resume, legacy repair, validation, storage and origin isolation");
            }
        } finally {
            new OfflineLibrary(root).forget();
            expect(root.getParentFile().delete(), "remove temporary directory");
        }
    }

    private static void run(File root) throws Exception {
        var before = manifest(LIB, "One", new Paper(A, "A", "PDF-A", "note-A", "A-image"),
                new Paper(B, "Remove", "PDF-B", "note-B", null), new Paper(C, "C", "PDF-C", "note-C", null));
        var after = manifest(LIB, "Two", new Paper(A, "New title", "PDF-A", "new note-A", "new A-image"),
                new Paper(C, "C", "new PDF-C", "note-C", null), new Paper(D, "New", "PDF-A", "note-D", null));
        OfflineLibrary store = new OfflineLibrary(root);
        var started = new CountDownLatch(2);
        store.sync(PHONE, before, new OfflineLibrary.Transfer(), (asset, receiver) -> {
            started.countDown();
            expect(started.await(2, TimeUnit.SECONDS), "independent downloads should overlap");
            deliver(asset, receiver);
        }, SILENT);
        store = new OfflineLibrary(root);
        expect("PDF-A".equals(read(store, PHONE, before, A, null, true)), "cold start original");
        expect("A-image".equals(read(store, PHONE, before, A, "p1-b1", false)), "cold start figure");
        expect(read(store, PHONE, before, B, null, false).contains("note-B"), "cold start reading");
        expect(read(store, RESCAN, before, A, null, true) == null, "new token cannot read a previous pairing's files");
        expect(store.replacement(OTHER, before), "same library id from another Mac requires confirmation");
        expect(!store.replacement(RESCAN, before), "same Mac/library may reuse verified hashes after rescanning");

        Set<OfflineLibrary.Asset> downloaded = ConcurrentHashMap.newKeySet();
        var interrupted = new OfflineLibrary.Transfer();
        var savedReading = new CountDownLatch(1);
        OfflineLibrary.Asset finished = after.papers.get(A).reading();
        try {
            store.sync(PHONE, after, interrupted, (asset, receiver) -> {
                downloaded.add(asset);
                if (asset.equals(finished)) {
                    deliver(asset, receiver);
                    savedReading.countDown();
                } else {
                    expect(savedReading.await(2, TimeUnit.SECONDS), "first file did not finish");
                    interrupted.cancel();
                    interrupted.check();
                }
            }, SILENT);
            throw new AssertionError("cancelled sync returned success");
        } catch (OfflineLibrary.Stopped expected) { }
        store = new OfflineLibrary(root);
        expect(read(store, PHONE, after, A, null, true) == null, "cancelled revision is not visible");
        expect("PDF-B".equals(read(store, PHONE, before, B, null, true)), "old revision survived the interrupted sync");
        downloaded.clear();
        var delta = store.sync(PHONE, after, new OfflineLibrary.Transfer(), (asset, receiver) -> {
            downloaded.add(asset); deliver(asset, receiver);
        }, SILENT);
        expect(delta.equals(new OfflineLibrary.Delta(1, 2, 1, true)), "delta reports metadata/addition/change/removal/settings");
        expect(downloaded.equals(Set.of(after.papers.get(A).images().get("p1-b1"), after.papers.get(C).pdf(), after.papers.get(D).reading())),
                "retry reuses completed staged data, deduplicating original used by A and D");
        expect(read(store, PHONE, before, B, null, true) == null && read(store, PHONE, after, B, null, true) == null,
                "previous revision and removed paper no longer available");
        expect(read(store, PHONE, after, A, null, false).contains("new note-A"), "new notes accessible offline");

        var otherLibrary = manifest(OTHER_LIB, "Three", new Paper(A, "Other", "PDF-A", "other note", null));
        expect(store.replacement(PHONE, otherLibrary), "library id change on same connection requires confirmation");
        for (int lengthChange : new int[] {0, -1, 1}) {
            try {
                store.sync(PHONE, otherLibrary, new OfflineLibrary.Transfer(), (asset, receiver) -> {
                    byte[] source = CONTENT.get(asset.hash()), bad = Arrays.copyOf(source, source.length + lengthChange);
                    bad[0] ^= 1;
                    receiver.save(0, new ByteArrayInputStream(bad));
                }, SILENT);
                throw new AssertionError("published invalid asset");
            } catch (OfflineLibrary.InvalidAsset | EOFException expected) { }
            expect("PDF-A".equals(read(new OfflineLibrary(root), PHONE, after, A, null, true)), "invalid replacement preserved old original");
        }
        try {
            store.sync(OTHER, otherLibrary, new OfflineLibrary.Transfer(), (asset, receiver) -> { throw new IOException("lost network"); }, SILENT);
            throw new AssertionError("network failure returned success");
        } catch (IOException expected) { }
        expect(read(new OfflineLibrary(root), OTHER, otherLibrary, A, null, true) == null, "new identity cannot observe failed replacement");

        File noSpace = new File(root.getPath()) { @Override public long getUsableSpace() { return 0; } };
        try {
            new OfflineLibrary(noSpace).sync(PHONE, otherLibrary, new OfflineLibrary.Transfer(), (asset, receiver) -> {
                throw new AssertionError("attempted download without sufficient space");
            }, SILENT);
            throw new AssertionError("no-space sync claimed success");
        } catch (OfflineLibrary.Storage expected) { }
        expect("new PDF-C".equals(read(new OfflineLibrary(root), PHONE, after, C, null, true)), "storage failure preserved old snapshot");

        downloaded.clear();
        store.sync(OTHER, otherLibrary, new OfflineLibrary.Transfer(), (asset, receiver) -> {
            downloaded.add(asset); deliver(asset, receiver);
        }, SILENT);
        expect(downloaded.contains(otherLibrary.papers.get(A).pdf()), "different identities never reuse previous scope's original");
        store = new OfflineLibrary(root);
        expect(read(store, PHONE, after, C, null, true) == null && "PDF-A".equals(read(store, OTHER, otherLibrary, A, null, true)),
                "completed replacement exposes only the new identity after relaunch");
        store.forget();
        expect(!root.exists() && new OfflineLibrary(root).visible(OTHER) == null, "forget removes published and unreferenced data");
    }

    private static final int CUT = 173_913;

    private static OfflineLibrary.Manifest pdf(String library, String title, String contents) throws Exception {
        return manifest(library, "Saved", new Paper(A, title, contents, "same reading", null));
    }

    private static void cut(File root, OfflineLibrary.Manifest next, boolean corrupt) throws Exception {
        try {
            new OfflineLibrary(root).sync(PHONE, next, new OfflineLibrary.Transfer(), (asset, receiver) -> {
                expect(asset.equals(next.papers.get(A).pdf()) && receiver.offset() == 0, "expected a fresh PDF");
                byte[] prefix = Arrays.copyOf(CONTENT.get(asset.hash()), CUT);
                if (corrupt) prefix[0] ^= 1;
                receiver.save(0, new InputStream() {
                    int pos;
                    @Override public int read() throws IOException {
                        if (pos == prefix.length) throw new SocketException("simulated link loss");
                        return prefix[pos++] & 0xff;
                    }
                    @Override public int read(byte[] target, int off, int count) throws IOException {
                        if (pos == prefix.length) throw new SocketException("simulated link loss");
                        int n = Math.min(count, prefix.length - pos);
                        System.arraycopy(prefix, pos, target, off, n);
                        pos += n;
                        return n;
                    }
                });
            }, SILENT);
            throw new AssertionError("interrupted PDF was published");
        } catch (SocketException expected) { }
    }

    private static void resume(File root) throws Exception {
        String large = "0123456789abcdef".repeat(65_536);
        var old = pdf(LIB, "Old", "last usable PDF");
        new OfflineLibrary(root).sync(PHONE, old, new OfflineLibrary.Transfer(), OfflineLibraryCheck::deliver, SILENT);
        var next = pdf(LIB, "Proposed", "new " + large);
        cut(root, next, false);
        var reopened = new OfflineLibrary(root);
        expect("last usable PDF".equals(read(reopened, PHONE, old, A, null, true)), "interrupted PDF replaced the old shelf");
        expect(read(reopened, PHONE, next, A, null, true) == null, "incomplete snapshot is visible");
        IOException stale = new IOException("request rejected: stale manifest");
        try {
            reopened.sync(PHONE, next, new OfflineLibrary.Transfer(), (asset, receiver) -> {
                expect(receiver.offset() == CUT, "lost the prefix when reopening");
                throw stale;
            }, SILENT);
            throw new AssertionError("expired manifest was published");
        } catch (IOException expected) { expect(expected == stale, "stale manifest did not reach the download"); }

        var revised = pdf(LIB, "Updated title", "new " + large);
        long[] progress = {CUT};
        new OfflineLibrary(root).sync(PHONE, revised, new OfflineLibrary.Transfer(), (asset, receiver) -> {
            expect(receiver.offset() == CUT, "a fresh manifest with the same asset should retain the prefix");
            deliver(asset, receiver);
        }, (done, bytes, count, total) -> {
            expect(done >= progress[0] && done <= bytes, "resumed transfer reported incorrect byte progress");
            progress[0] = done;
        });
        expect(("new " + large).equals(read(new OfflineLibrary(root), PHONE, revised, A, null, true)), "resumed PDF contents");

        var legacy = pdf(LIB, "Legacy bridge", "legacy " + large);
        cut(root, legacy, true);
        new OfflineLibrary(root).sync(PHONE, legacy, new OfflineLibrary.Transfer(), (asset, receiver) -> {
            expect(receiver.offset() == CUT, "legacy fallback should still attempt resume first");
            receiver.save(0, new ByteArrayInputStream(CONTENT.get(asset.hash())));
        }, SILENT);
        expect(("legacy " + large).equals(read(new OfflineLibrary(root), PHONE, legacy, A, null, true)), "200 fallback appended to old bytes");

        var damaged = pdf(LIB, "Damaged prefix", "damaged " + large);
        cut(root, damaged, true);
        try {
            new OfflineLibrary(root).sync(PHONE, damaged, new OfflineLibrary.Transfer(), (asset, receiver) -> {
                expect(receiver.offset() == CUT, "resume case did not use the damaged prefix");
                deliver(asset, receiver);
            }, SILENT);
            throw new AssertionError("the saved prefix was not verified");
        } catch (OfflineLibrary.InvalidAsset expected) { }
        expect(new OfflineLibrary(root).visible(PHONE).revision.equals(legacy.revision), "hash failure changed the committed snapshot");
        new OfflineLibrary(root).sync(PHONE, damaged, new OfflineLibrary.Transfer(), (asset, receiver) -> {
            expect(receiver.offset() == 0, "bad prefix poisoned the next attempt");
            deliver(asset, receiver);
        }, SILENT);

        for (int i = 0; i < 4; i++) {
            String shared = i + large;
            var source = pdf(LIB, "Same bytes", shared);
            cut(root, source, false);
            var destination = i == 2 ? pdf(OTHER_LIB, "Another library", shared) : source;
            if (i == 3) {
                JSONObject changed = new JSONObject(source.contents.toString());
                JSONObject original = changed.getJSONArray("entries").getJSONObject(0).getJSONObject("pdf");
                original.put("bytes", original.getLong("bytes") + 1);
                destination = new OfflineLibrary.Manifest(changed.toString().getBytes(StandardCharsets.UTF_8));
            }
            OfflineLibrary.Owner recipient = i == 0 ? RESCAN : i == 1 ? OTHER : PHONE;
            try {
                new OfflineLibrary(root).sync(recipient, destination, new OfflineLibrary.Transfer(), (asset, receiver) -> {
                    expect(receiver.offset() == 0, "a different pairing, source or declared size inherited an unverified prefix");
                    throw new SocketException("simulated link loss");
                }, SILENT);
                throw new AssertionError("failed replacement was published");
            } catch (SocketException expected) { }
        }
    }

    private static void slowLink(File root) throws Exception {
        Paper[] papers = new Paper[12];
        for (int i = 0; i < papers.length; i++) papers[i] = new Paper(String.format("%032x", i), "Paper " + i,
                "%PDF fixture " + i, "note " + i, "figure " + i);
        var next = manifest(LIB, "Slow link", papers);
        long started = System.nanoTime();
        new OfflineLibrary(root).sync(PHONE, next, new OfflineLibrary.Transfer(), (asset, receiver) -> {
            Thread.sleep(40);
            deliver(asset, receiver);
        }, SILENT);
        System.out.printf("%d assets with 40 ms request delay: %d ms, versus %d ms of sequential request waits alone%n",
                next.assets.size(), TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started), next.assets.size() * 40);
    }
}
