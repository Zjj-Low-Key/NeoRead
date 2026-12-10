package app.neoread.companion;

import java.io.EOFException;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorCompletionService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import static java.nio.file.StandardCopyOption.ATOMIC_MOVE;
import static java.nio.file.StandardOpenOption.READ;
import static java.nio.file.StandardCopyOption.REPLACE_EXISTING;

/** Verified blobs are immutable; one atomic manifest rename makes a whole snapshot visible. */
final class OfflineLibrary {
    static final String ID = "[a-f0-9]{32}";
    static final String HASH = "[a-f0-9]{64}";
    static final String BLOCK = "p[1-9][0-9]{0,6}-b[1-9][0-9]{0,6}";
    static final int MANIFEST_LIMIT = 32 * 1024 * 1024;
    private static final long MIB = 1024 * 1024L;
    private static final int DOWNLOAD_WORKERS = 4;
    private static final Pattern ID_PATTERN = Pattern.compile(ID), HASH_PATTERN = Pattern.compile(HASH), BLOCK_PATTERN = Pattern.compile(BLOCK);

    record Owner(String peer, String pair) {}
    record Asset(String path, String mime, String hash, long bytes) {}
    record Paper(JSONObject metadata, Asset pdf, Asset reading, Map<String, Asset> images) {}
    record Delta(int added, int changed, int removed, boolean settingsChanged) {
        JSONObject view() throws JSONException {
            return new JSONObject().put("added", added).put("changed", changed).put("removed", removed)
                    .put("settingsChanged", settingsChanged);
        }
    }

    static final class Manifest {
        final String libraryId, revision;
        final JSONObject contents;
        final Map<String, Paper> papers = new HashMap<>();
        final Map<String, Asset> studies = new HashMap<>();
        final Map<String, Asset> assets = new LinkedHashMap<>();

        Manifest(byte[] raw) throws JSONException {
            this(new JSONObject(new String(raw, StandardCharsets.UTF_8)), hex(digest().digest(raw)));
        }

        private Manifest(JSONObject contents, String revision) throws JSONException {
            this.contents = contents;
            this.revision = revision;
            if (!Integer.valueOf(1).equals(contents.get("version"))) throw new JSONException("Invalid manifest version");
            libraryId = checkedString(contents, "libraryId", ID_PATTERN);
            JSONArray metadata = contents.getJSONArray("papers"), entries = contents.getJSONArray("entries");
            contents.getJSONArray("categories");
            if (!(contents.get("includeChildren") instanceof Boolean) || metadata.length() != entries.length()) {
                throw new JSONException("Invalid manifest metadata");
            }
            Map<String, JSONObject> byId = new HashMap<>();
            for (int i = 0; i < metadata.length(); i++) {
                JSONObject paper = metadata.getJSONObject(i);
                if (byId.put(checkedString(paper, "id", ID_PATTERN), paper) != null) {
                    throw new JSONException("Duplicate paper metadata");
                }
            }
            for (int i = 0; i < entries.length(); i++) {
                JSONObject entry = entries.getJSONObject(i);
                String id = checkedString(entry, "id", ID_PATTERN);
                JSONObject paper = byId.remove(id);
                if (paper == null) throw new JSONException("Unexpected paper entry");
                String path = "/v1/offline/papers/" + id;
                Asset pdf = asset(entry.getJSONObject("pdf"), path + "/pdf", "application/pdf", 2048 * MIB);
                Asset reading = asset(entry.getJSONObject("reading"), path + "/reading", "application/json", 128 * MIB);
                Map<String, Asset> images = new HashMap<>();
                JSONArray figures = entry.getJSONArray("images");
                for (int k = 0; k < figures.length(); k++) {
                    JSONObject image = figures.getJSONObject(k);
                    String block = checkedString(image, "id", BLOCK_PATTERN);
                    if (images.put(block, asset(image, path + "/images/" + block, "image/png", 16 * MIB)) != null) {
                        throw new JSONException("Duplicate figure");
                    }
                }
                papers.put(id, new Paper(paper, pdf, reading, images));
            }
            JSONArray notes = contents.optJSONArray("studies");
            if (notes != null) for (int i = 0; i < notes.length(); i++) {
                JSONObject item = notes.getJSONObject(i);
                String kind = item.getString("kind");
                if (!kind.equals("math") && !kind.equals("classic")) throw new JSONException("Invalid study kind");
                Asset a = asset(item, "/v1/offline/study", "application/json", 32 * MIB);
                studies.put(a.hash, a);
            }
        }

        private Asset asset(JSONObject item, String stem, String mime, long max) throws JSONException {
            String hash = checkedString(item, "hash", HASH_PATTERN);
            Object count = item.get("bytes");
            if (!(count instanceof Integer || count instanceof Long)) throw new JSONException("Invalid asset size");
            long bytes = ((Number) count).longValue();
            if (bytes < 1 || bytes > max) throw new JSONException("Asset outside size bounds");
            Asset asset = new Asset(stem + "/" + hash, mime, hash, bytes);
            Asset duplicate = assets.putIfAbsent(hash, asset);
            if (duplicate != null && duplicate.bytes != bytes) throw new JSONException("Conflicting asset size");
            return asset;
        }

        JSONObject shelf() throws JSONException {
            return new JSONObject().put("revision", revision).put("papers", contents.getJSONArray("papers"))
                    .put("studies", contents.optJSONArray("studies"))
                    .put("categories", contents.getJSONArray("categories")).put("includeChildren", contents.getBoolean("includeChildren"));
        }
    }

    static final class Stopped extends IOException { }
    static final class InvalidAsset extends IOException { }
    static final class Storage extends IOException {
        Storage(IOException cause) { super(cause); }
    }
    @FunctionalInterface interface Download { void copy(Asset asset, Receiver receiver) throws Exception; }
    interface Receiver {
        long offset();
        void save(long offset, InputStream stream) throws IOException;
    }
    @FunctionalInterface interface Progress { void update(long done, long bytes, int count, int total); }

    static class Transfer {
        private volatile boolean cancelled;
        private volatile boolean aborted;
        private boolean finished;
        synchronized boolean cancel() {
            if (finished) return false;
            cancelled = true;
            stopRequests();
            return true;
        }
        final synchronized void abort() {
            aborted = true;
            stopRequests();
        }
        void stopRequests() { }
        final void checkWork() throws Stopped { if (cancelled || aborted) throw new Stopped(); }
        final void check() throws Stopped { if (cancelled) throw new Stopped(); }
        final synchronized void finish() throws Stopped {
            check();
            finished = true;
        }
        final synchronized void commit(File source, File target) throws IOException {
            check();
            move(source, target);
            finished = true;
        }
    }

    private record Snapshot(Owner owner, Manifest manifest) { }
    private record Pending(Asset asset, File file, File part, long offset) { }
    private final File root, manifestFile, stage;
    private Snapshot active;
    private boolean unreadable;

    OfflineLibrary(File root) {
        this.root = root;
        manifestFile = new File(root, "current.json");
        stage = new File(root, "staging");
        if (manifestFile.isFile()) {
            try {
                byte[] raw = readManifest(manifestFile);
                JSONObject saved = new JSONObject(new String(raw, StandardCharsets.UTF_8));
                Owner owner = new Owner(checkedString(saved, "peer", HASH_PATTERN), checkedString(saved, "pair", HASH_PATTERN));
                active = new Snapshot(owner, new Manifest(saved.getJSONObject("manifest"), checkedString(saved, "revision", HASH_PATTERN)));
            } catch (IOException | JSONException e) { unreadable = true; }
        }
    }

    private static String checkedString(JSONObject from, String key, Pattern pattern) throws JSONException {
        if (!(from.get(key) instanceof String value) || !pattern.matcher(value).matches()) throw new JSONException("Invalid " + key);
        return value;
    }

    private static byte[] readManifest(File file) throws IOException {
        // Android's JSON serializer may escape slash characters that arrived unescaped.
        int limit = 2 * MANIFEST_LIMIT + 1024;
        try (InputStream in = new FileInputStream(file)) {
            long length = file.length();
            if (length < 1 || length > limit) throw new IOException("Invalid saved manifest size");
            byte[] raw = new byte[(int) length];
            int offset = 0;
            while (offset < raw.length) {
                int n = in.read(raw, offset, raw.length - offset);
                if (n < 0) throw new IOException("Truncated manifest");
                offset += n;
            }
            if (in.read() != -1) throw new IOException("Manifest changed");
            return raw;
        }
    }

    synchronized Manifest visible(Owner owner) { return active != null && active.owner.equals(owner) ? active.manifest : null; }
    synchronized boolean unreadable() { return unreadable; }

    synchronized boolean replacement(Owner owner, Manifest next) {
        return active != null && (!active.owner.peer.equals(owner.peer) || !active.manifest.libraryId.equals(next.libraryId));
    }

    synchronized FileInputStream open(Owner owner, String revision, String id, String image, boolean pdf) throws IOException {
        Manifest manifest = visible(owner);
        Paper paper = manifest != null && manifest.revision.equals(revision) ? manifest.papers.get(id) : null;
        if (paper == null) return null;
        Asset asset = pdf ? paper.pdf : image == null ? paper.reading : paper.images.get(image);
        if (asset == null) return null;
        File file = new File(scope(owner, manifest), asset.hash);
        if (!available(file, asset)) throw new IOException("Missing asset");
        return new FileInputStream(file);
    }

    synchronized FileInputStream openStudy(Owner owner, String revision, String hash) throws IOException {
        Manifest m = visible(owner);
        Asset a = m != null && m.revision.equals(revision) ? m.studies.get(hash) : null;
        if (a == null) return null;
        File file = new File(scope(owner, m), a.hash);
        if (!available(file, a)) throw new IOException("Missing study");
        return new FileInputStream(file);
    }

    private File scope(Owner owner, Manifest manifest) { return new File(root, owner.peer + "-" + manifest.libraryId); }

    // Call on the single sync/mutation worker. Reads on the WebView/PDF worker never take the staging lock.
    Delta sync(Owner owner, Manifest next, Transfer transfer, Download download, Progress progress) throws Exception {
        Snapshot before;
        synchronized (this) { before = active; }
        File target = scope(owner, next);
        File old = before == null ? null : scope(before.owner, before.manifest);
        Set<String> retain = new HashSet<>(next.assets.keySet());
        if (target.equals(old)) retain.addAll(before.manifest.assets.keySet());
        transfer.check();
        ensureDirectory(root);
        pruneRoot(target, old);
        ensureDirectory(target);
        long bytes = 0, onDisk = 0;
        List<Pending> pending = new ArrayList<>();
        for (Asset asset : next.assets.values()) {
            File file = new File(target, asset.hash);
            if (available(file, asset)) continue;
            // Unverified bytes may only be appended under the pairing that
            // fetched them. Verified files can still be reused after rescanning
            // the same Mac/library, once it has authenticated a fresh manifest.
            String name = asset.hash + "-" + asset.bytes + "-" + owner.pair + ".part";
            File part = new File(target, name);
            long offset = part.length();
            if (offset > asset.bytes) offset = 0;
            if (offset > 0) retain.add(name);
            pending.add(new Pending(asset, file, part, offset));
            bytes += asset.bytes;
            onDisk += offset;
        }
        pruneBlobs(target, retain);
        transfer.check();
        if (before != null && before.owner.equals(owner) && before.manifest.revision.equals(next.revision) && pending.isEmpty()) {
            transfer.finish();
            return new Delta(0, 0, 0, false);
        }
        byte[] saved = new JSONObject().put("peer", owner.peer).put("pair", owner.pair).put("revision", next.revision)
                .put("manifest", next.contents).toString().getBytes(StandardCharsets.UTF_8);
        checkSpace(bytes - onDisk + saved.length);
        Meter meter = new Meter(progress, bytes, pending.size(), onDisk);
        meter.update(0, false);
        try {
            if (pending.size() == 1) receive(pending.get(0), new byte[64 * 1024], download, transfer, meter);
            else if (!pending.isEmpty()) receiveAll(pending, download, transfer, meter);
            transfer.check();
            writeManifest(saved);
            syncDirectory(target);
            synchronized (this) {
                try { transfer.commit(stage, manifestFile); }
                catch (Stopped e) { throw e; }
                catch (IOException e) { throw new Storage(e); }
                active = new Snapshot(owner, next);
                unreadable = false;
            }
        } finally {
            // A cancellation or process death never publishes an incomplete file.
            stage.delete();
        }
        // Publication already succeeded. If cleanup is interrupted or fails, the next sync/Forget retries it.
        try {
            syncDirectory(root);
            pruneRoot(target, null);
            pruneBlobs(target, next.assets.keySet());
        }
        catch (Storage ignored) { }
        return delta(before != null && target.equals(old) ? before.manifest : null, next);
    }

    private static final class Meter {
        private final Progress progress;
        private final long bytes;
        private final int total;
        private long done;
        private int count;

        Meter(Progress progress, long bytes, int total, long done) {
            this.progress = progress;
            this.bytes = bytes;
            this.total = total;
            this.done = done;
        }

        synchronized void update(long more, boolean verified) {
            done += more;
            if (verified) count++;
            progress.update(done, bytes, count, total);
        }
    }

    private void receiveAll(List<Pending> pending, Download download, Transfer transfer, Meter meter) throws Exception {
        int count = Math.min(DOWNLOAD_WORKERS, pending.size());
        var workers = Executors.newFixedThreadPool(count);
        var completed = new ExecutorCompletionService<Void>(workers);
        var cursor = new AtomicInteger();
        boolean success = false;
        try {
            for (int i = 0; i < count; i++) completed.submit(() -> {
                byte[] buffer = new byte[64 * 1024];
                for (int j; (j = cursor.getAndIncrement()) < pending.size();) {
                    receive(pending.get(j), buffer, download, transfer, meter);
                }
                return null;
            });
            for (int i = 0; i < count; i++) completed.take().get();
            success = true;
        } catch (ExecutionException e) {
            if (e.getCause() instanceof Exception cause) throw cause;
            throw (Error) e.getCause();
        } finally {
            if (!success) transfer.abort();
            workers.shutdown();
            // The next sync/Forget may prune these files as soon as we return.
            // In particular, wait for all cancelled response bodies to close.
            if (!success) {
                boolean interrupted = false;
                while (!workers.isTerminated()) {
                    try { workers.awaitTermination(Long.MAX_VALUE, TimeUnit.NANOSECONDS); }
                    catch (InterruptedException e) { interrupted = true; }
                }
                if (interrupted) Thread.currentThread().interrupt();
            }
        }
    }

    private void receive(Pending pending, byte[] buffer, Download download, Transfer transfer, Meter meter) throws Exception {
        transfer.checkWork();
        class Sink implements Receiver {
            long position = pending.offset;
            boolean saved;

            @Override public long offset() { return pending.offset; }

            @Override public void save(long offset, InputStream stream) throws IOException {
                if (saved || (offset != 0 && offset != pending.offset)) throw new InvalidAsset();
                stageAsset(pending, offset, stream, buffer, transfer, next -> {
                    meter.update(next - position, false);
                    position = next;
                });
                saved = true;
                meter.update(0, true);
            }
        }
        Sink sink = new Sink();
        if (pending.offset == pending.asset.bytes) {
            // The process may have died between the last write and verification.
            sink.save(pending.offset, null);
        } else {
            download.copy(pending.asset, sink);
            if (!sink.saved) throw new InvalidAsset();
        }
    }

    private static Delta delta(Manifest before, Manifest after) {
        if (before == null) return new Delta(after.papers.size(), 0, 0, true);
        int added = 0, changed = 0, removed = 0;
        for (var entry : after.papers.entrySet()) {
            Paper a = entry.getValue(), b = before.papers.get(entry.getKey());
            if (b == null) added++;
            else if (!a.pdf.equals(b.pdf) || !a.reading.equals(b.reading) || !a.images.equals(b.images)
                    || !a.metadata.toString().equals(b.metadata.toString())) changed++;
        }
        for (String id : before.papers.keySet()) if (!after.papers.containsKey(id)) removed++;
        return new Delta(added, changed, removed,
                !after.contents.optJSONArray("categories").toString().equals(before.contents.optJSONArray("categories").toString())
                        || after.contents.optBoolean("includeChildren") != before.contents.optBoolean("includeChildren"));
    }

    @FunctionalInterface private interface ByteProgress { void update(long done); }

    private void stageAsset(Pending pending, long size, InputStream stream, byte[] buffer, Transfer transfer, ByteProgress progress) throws IOException {
        Asset asset = pending.asset;
        MessageDigest sha = digest();
        if (size > 0) hashPrefix(pending.part, size, buffer, transfer, sha);
        transfer.checkWork();
        try (FileOutputStream out = stagingStream(pending.part, size > 0)) {
            if (size != pending.offset) progress.update(size);
            while (size < asset.bytes) {
                transfer.checkWork();
                int n = stream.read(buffer, 0, (int) Math.min(buffer.length, asset.bytes - size));
                if (n == -1) throw new EOFException("Incomplete offline asset");
                sha.update(buffer, 0, n);
                try { out.write(buffer, 0, n); }
                catch (IOException e) { throw new Storage(e); }
                size += n;
                progress.update(size);
            }
            transfer.checkWork();
            if ((stream != null && stream.read() != -1) || !hex(sha.digest()).equals(asset.hash)) throw new InvalidAsset();
            try { out.getFD().sync(); }
            catch (IOException e) { throw new Storage(e); }
        } catch (InvalidAsset e) {
            remove(pending.part);
            throw e;
        }
        transfer.checkWork();
        try { move(pending.part, pending.file); }
        catch (IOException e) { throw new Storage(e); }
    }

    private static void hashPrefix(File part, long remaining, byte[] buffer, Transfer transfer, MessageDigest sha) throws IOException {
        try (InputStream in = new FileInputStream(part)) {
            while (remaining > 0) {
                transfer.checkWork();
                int n = in.read(buffer, 0, (int) Math.min(buffer.length, remaining));
                if (n == -1) throw new EOFException("Incomplete offline prefix");
                sha.update(buffer, 0, n);
                remaining -= n;
            }
        } catch (Stopped e) { throw e; }
        catch (IOException e) { throw new Storage(e); }
    }

    private void writeManifest(byte[] bytes) throws Storage {
        try (FileOutputStream out = stagingStream(stage, false)) {
            out.write(bytes);
            out.getFD().sync();
        } catch (IOException e) { throw new Storage(e); }
    }

    private static FileOutputStream stagingStream(File file, boolean append) throws Storage {
        try { return new FileOutputStream(file, append); }
        catch (IOException e) { throw new Storage(e); }
    }

    private static void move(File from, File to) throws IOException { Files.move(from.toPath(), to.toPath(), ATOMIC_MOVE, REPLACE_EXISTING); }
    private static boolean available(File file, Asset asset) { return file.isFile() && file.length() == asset.bytes; }
    private void checkSpace(long bytes) throws Storage { if (root.getUsableSpace() < bytes + MIB) throw new Storage(null); }
    private static void ensureDirectory(File dir) throws Storage { if (!dir.mkdirs() && !dir.isDirectory()) throw new Storage(null); }

    private static void syncDirectory(File directory) throws Storage {
        try (FileChannel channel = FileChannel.open(directory.toPath(), READ)) { channel.force(true); }
        catch (IOException e) { throw new Storage(e); }
    }

    synchronized void forget() throws Storage {
        remove(manifestFile);
        active = null;
        unreadable = false;
        remove(root);
    }

    private void pruneRoot(File target, File old) throws Storage {
        for (File file : children(root)) if (!file.equals(manifestFile) && !file.equals(target) && !file.equals(old)) remove(file);
    }

    private static void pruneBlobs(File folder, Set<String> retained) throws Storage {
        for (File file : children(folder)) if (!retained.contains(file.getName())) remove(file);
    }

    private static File[] children(File dir) throws Storage {
        File[] files = dir.listFiles();
        if (files == null) throw new Storage(null);
        return files;
    }

    private static void remove(File file) throws Storage {
        if (file.isDirectory()) for (File child : children(file)) remove(child);
        if (!file.delete() && file.exists()) throw new Storage(null);
    }

    static MessageDigest digest() {
        try { return MessageDigest.getInstance("SHA-256"); }
        catch (NoSuchAlgorithmException e) { throw new AssertionError(e); }
    }

    static String hex(byte[] raw) {
        char[] digits = "0123456789abcdef".toCharArray(), out = new char[raw.length * 2];
        for (int i = 0; i < raw.length; i++) {
            out[2 * i] = digits[(raw[i] & 255) >>> 4];
            out[2 * i + 1] = digits[raw[i] & 15];
        }
        return new String(out);
    }
}
