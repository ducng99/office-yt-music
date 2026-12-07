import type { Database } from "bun:sqlite";
import { extractVideoId } from "@office-music/shared";
import type { BlacklistEntry, PersonalState, PlayerReport, PublicState, QueueItem, QueueStatus, SearchResult, SessionUser, Track } from "@office-music/shared";
import type { Controller } from "./controller-hub.ts";
import { getSettings } from "./settings.ts";
import { nzDate } from "./nz-date.ts";

const MAX_SEND_ATTEMPTS = 2;
const PLAY_START_GRACE_MS = 15_000;
const HOUR_MS = 60 * 60 * 1000;

export class MusicError extends Error {}

interface CurrentPlay {
    id: number;
    videoId: string;
    title: string;
    artist: string;
    thumbnail: string;
    skipping: boolean;
    golden: boolean;
    explicit: boolean;
    position: number;
    duration: number;
    isPaused: boolean;
    reportedAt: number;
    startedAt: number;
}

interface QueueRow {
    id: number;
    video_id: string;
    title: string;
    artist: string;
    thumbnail: string;
    user_id: number;
    status: QueueStatus;
    send_attempts: number;
    golden: number;
    explicit: number;
}

function toQueueItem(row: QueueRow): QueueItem {
    return {
        id: row.id,
        videoId: row.video_id,
        title: row.title,
        artist: row.artist,
        thumbnail: row.thumbnail,
        status: row.status,
        golden: row.golden === 1,
        explicit: row.explicit === 1
    };
}

interface BlacklistRow {
    video_id: string;
    title: string;
    artist: string;
    thumbnail: string;
    created_at: number;
    skip_count: number;
}

export class MusicService {
    private db: Database;
    private controller: Controller;
    private broadcast: (state: PublicState) => void;
    private clock: () => number;
    private currentPlay: CurrentPlay | null = null;
    private playerIdle = false;
    private playRequestedAt = 0;

    constructor(db: Database, controller: Controller, broadcast: (state: PublicState) => void, clock: () => number = Date.now) {
        this.db = db;
        this.controller = controller;
        this.broadcast = broadcast;
        this.clock = clock;
    }

    publicState(): PublicState {
        const settings = getSettings(this.db);
        const current = this.currentPlay;

        return {
            controllerOnline: this.controller.online,
            allowExplicit: settings.allowExplicit,
            nowPlaying: current
                ? {
                    playId: current.id,
                    golden: current.golden,
                    explicit: current.explicit,
                    videoId: current.videoId,
                    title: current.title,
                    artist: current.artist,
                    thumbnail: current.thumbnail,
                    position: current.position,
                    duration: current.duration,
                    isPaused: current.isPaused,
                    reportedAt: current.reportedAt
                }
                : null,
            votes: {
                voteCount: current ? this.countVotesForPlay(current.id) : 0,
                threshold: settings.skipThreshold,
                windowSeconds: settings.voteWindowSeconds,
                secondsLeft: current ? this.voteSecondsLeft(current, settings.voteWindowSeconds) : 0
            },
            queue: this.listQueue()
        };
    }

    personalState(userId: number): PersonalState {
        const settings = getSettings(this.db);
        const used = this.countVotesForUserToday(userId);
        const current = this.currentPlay;
        const youVoted = current
            ? this.db.query("SELECT 1 FROM votes WHERE user_id = ? AND play_id = ?").get(userId, current.id) !== null
            : false;
        const goldenBuzzerAvailable = this.db.query("SELECT 1 FROM golden_buzzers WHERE user_id = ? AND nz_date = ?").get(userId, nzDate(this.clock())) === null;
        const queuedItemIds = this.db.query<{ id: number }, [number]>(
            "SELECT id FROM queue_items WHERE user_id = ? AND status IN ('pending', 'sent') ORDER BY id"
        ).all(userId).map((row) => row.id);

        return {
            youVoted,
            goldenBuzzerAvailable,
            votesLeftToday: Math.max(0, settings.dailyVoteLimit - used),
            dailyVoteLimit: settings.dailyVoteLimit,
            queuedItemIds
        };
    }

    notifyChanged(): void {
        this.broadcast(this.publicState());
    }

    async handlePlayerReport(report: PlayerReport): Promise<void> {
        const now = this.clock();
        const current = this.currentPlay;
        this.playerIdle = false;

        if (current && current.videoId === report.videoId) {
            current.position = report.position;
            current.duration = report.duration;
            current.isPaused = report.isPaused;
            current.reportedAt = now;
            const metadataChanged = report.title !== current.title || report.artist !== current.artist || report.thumbnail !== current.thumbnail;
            if (report.title && report.artist && metadataChanged) {
                current.title = report.title;
                current.artist = report.artist;
                current.thumbnail = report.thumbnail;
                this.db.query("UPDATE plays SET title = ?, artist = ?, thumbnail = ? WHERE id = ?").run(report.title, report.artist, report.thumbnail, current.id);
            }
            if (report.explicit && !current.explicit) {
                current.explicit = true;
                this.db.query("UPDATE plays SET explicit = 1 WHERE id = ?").run(current.id);
            }
            this.notifyChanged();
            if (this.isExplicitBlocked(current.explicit)) {
                await this.autoSkip("Explicit");
            }
            return;
        }

        this.startPlay(report, now);
        this.reconcileSentItem(report.videoId);
        this.notifyChanged();
        if (this.isBlacklisted(report.videoId)) {
            await this.autoSkip("Blacklist");
        } else if (this.isExplicitBlocked(report.explicit)) {
            await this.autoSkip("Explicit");
        }
        await this.pushNextIfNeeded();
    }

    async handlePlayerIdle(): Promise<void> {
        this.playerIdle = true;
        if (this.currentPlay) {
            this.db.query("UPDATE plays SET ended_at = ? WHERE id = ?").run(this.clock(), this.currentPlay.id);
            this.currentPlay = null;
            this.notifyChanged();
        }
        await this.pushNextIfNeeded();
    }

    async vote(userId: number): Promise<PersonalState> {
        const current = this.currentPlay;
        if (!current) {
            throw new MusicError("Nothing is playing right now");
        }

        const settings = getSettings(this.db);
        const now = this.clock();
        const today = nzDate(now);

        const shouldSkip = this.db.transaction(() => {
            if (current.golden) {
                throw new MusicError("This song has the golden buzzer and can't be skipped");
            }
            if (current.skipping) {
                throw new MusicError("This song is already being skipped");
            }
            if (this.voteSecondsLeft(current, settings.voteWindowSeconds) <= 0) {
                throw new MusicError(`Voting to skip is only allowed during the first ${settings.voteWindowSeconds} seconds of a song`);
            }
            const alreadyVoted = this.db.query("SELECT 1 FROM votes WHERE user_id = ? AND play_id = ?").get(userId, current.id);
            if (alreadyVoted) {
                throw new MusicError("You already voted to skip this song");
            }
            if (this.countVotesForUserToday(userId) >= settings.dailyVoteLimit) {
                throw new MusicError(`You have used all ${settings.dailyVoteLimit} skip votes for today`);
            }

            this.db.query("INSERT INTO votes (user_id, play_id, nz_date, created_at) VALUES (?, ?, ?, ?)").run(userId, current.id, today, now);

            if (this.countVotesForPlay(current.id) >= settings.skipThreshold) {
                current.skipping = true;
                this.db.query("UPDATE plays SET skipped_by_vote = 1 WHERE id = ?").run(current.id);
                return true;
            }
            return false;
        })();

        if (shouldSkip) {
            try {
                await this.controller.send({ type: "skip" });
                this.recordSuccessfulSkip(current);
            } catch (error) {
                current.skipping = false;
                this.db.query("UPDATE plays SET skipped_by_vote = 0 WHERE id = ?").run(current.id);
                console.error("Skip failed:", error);
            }
        }

        this.notifyChanged();
        return this.personalState(userId);
    }

    async goldenBuzzer(userId: number, target: { queueItemId: number } | { playing: true }): Promise<PersonalState> {
        const now = this.clock();
        const today = nzDate(now);

        this.db.transaction(() => {
            const used = this.db.query("SELECT 1 FROM golden_buzzers WHERE user_id = ? AND nz_date = ?").get(userId, today);
            if (used) {
                throw new MusicError("You already used your golden buzzer today");
            }

            let videoId: string;
            if ("playing" in target) {
                const current = this.currentPlay;
                if (!current) {
                    throw new MusicError("Nothing is playing right now");
                }
                if (current.golden) {
                    throw new MusicError("This song already has the golden buzzer");
                }
                if (current.skipping) {
                    throw new MusicError("This song is already being skipped");
                }
                current.golden = true;
                this.db.query("UPDATE plays SET golden = 1 WHERE id = ?").run(current.id);
                videoId = current.videoId;
            } else {
                const row = this.db.query<QueueRow, [number]>("SELECT * FROM queue_items WHERE id = ?").get(target.queueItemId);
                if (!row || (row.status !== "pending" && row.status !== "sent")) {
                    throw new MusicError("That song is no longer in the queue");
                }
                if (row.golden) {
                    throw new MusicError("This song already has the golden buzzer");
                }
                this.db.query("UPDATE queue_items SET golden = 1 WHERE id = ?").run(row.id);
                videoId = row.video_id;
            }

            this.db.query("INSERT INTO golden_buzzers (user_id, nz_date, video_id, created_at) VALUES (?, ?, ?, ?)").run(userId, today, videoId, now);
        })();

        this.notifyChanged();
        return this.personalState(userId);
    }

    async search(query: string): Promise<SearchResult[]> {
        const trimmed = query.trim();
        if (!trimmed) {
            return [];
        }

        const videoId = extractVideoId(trimmed);
        if (videoId) {
            return this.controller.send({ type: "lookup", videoId });
        }
        const results = await this.controller.send({ type: "search", query: trimmed });
        return results.slice(0, 5);
    }

    async addToQueue(userId: number, input: string): Promise<QueueItem> {
        const videoId = extractVideoId(input);
        if (!videoId) {
            throw new MusicError("That doesn't look like a YouTube or YouTube Music link");
        }

        this.assertNotBlacklisted(videoId);
        this.assertNotDuplicate(videoId);
        this.assertUnderQueueLimit(userId);

        const [track] = await this.controller.send({ type: "lookup", videoId });
        if (!track) {
            throw new MusicError("Couldn't find that song");
        }
        if (this.isExplicitBlocked(track.explicit)) {
            throw new MusicError("Explicit songs are not allowed");
        }

        this.assertNotDuplicate(videoId);
        this.assertUnderQueueLimit(userId);

        const row = this.db.query<QueueRow, [number, string, string, string, string, number, number]>(
            "INSERT INTO queue_items (user_id, video_id, title, artist, thumbnail, explicit, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *"
        ).get(userId, videoId, track.title, track.artist, track.thumbnail, track.explicit ? 1 : 0, this.clock());

        if (!row) {
            throw new MusicError("Failed to add song");
        }

        this.notifyChanged();
        await this.pushNextIfNeeded();
        return toQueueItem(row);
    }

    async removeQueueItem(requester: SessionUser, itemId: number): Promise<void> {
        const row = this.db.query<QueueRow, [number]>("SELECT * FROM queue_items WHERE id = ?").get(itemId);
        if (!row || (row.status !== "pending" && row.status !== "sent")) {
            throw new MusicError("That song is no longer in the queue");
        }
        if (row.golden) {
            throw new MusicError("Songs with the golden buzzer can't be removed");
        }
        if (!requester.isAdmin && row.user_id !== requester.id) {
            throw new MusicError("You can only remove songs you added");
        }

        this.setQueueStatus(row.id, "removed");

        if (row.status === "sent") {
            try {
                await this.controller.send({ type: "removeFromQueue", videoId: row.video_id });
            } catch (error) {
                console.error("Remove from player queue failed:", error);
            }
        }

        this.notifyChanged();
        await this.pushNextIfNeeded();
    }

    async pushNextIfNeeded(): Promise<void> {
        if (!this.controller.online) {
            return;
        }
        const startNow = !this.currentPlay && this.playerIdle;
        if (!this.currentPlay && !startNow) {
            return;
        }
        if (startNow && this.clock() - this.playRequestedAt < PLAY_START_GRACE_MS) {
            return;
        }

        const sent = this.db.query<QueueRow, []>("SELECT * FROM queue_items WHERE status = 'sent'").get();
        if (sent && !startNow) {
            return;
        }
        if (sent) {
            this.reconcileSentItem(null);
        }
        const next = this.db.query<QueueRow, []>("SELECT * FROM queue_items WHERE status = 'pending' ORDER BY id LIMIT 1").get();
        if (!next) {
            if (sent) {
                this.notifyChanged();
            }
            return;
        }

        this.db.query("UPDATE queue_items SET status = 'sent', send_attempts = send_attempts + 1 WHERE id = ?").run(next.id);
        this.notifyChanged();

        try {
            if (startNow) {
                this.playRequestedAt = this.clock();
                await this.controller.send({ type: "play", videoId: next.video_id });
            } else {
                await this.controller.send({ type: "playNext", videoId: next.video_id });
            }
        } catch (error) {
            console.error(startNow ? "Play failed:" : "Play next failed:", error);
            this.playRequestedAt = 0;
            const latest = this.db.query<QueueRow, [number]>("SELECT * FROM queue_items WHERE id = ?").get(next.id);
            if (latest?.status === "sent") {
                this.setQueueStatus(next.id, "pending");
                this.notifyChanged();
            }
        }
    }

    listBlacklist(): BlacklistEntry[] {
        const rows = this.db.query<BlacklistRow, []>(
            `SELECT b.video_id, b.title, b.artist, b.thumbnail, b.created_at, COALESCE(s.skip_count, 0) AS skip_count
            FROM blacklist b LEFT JOIN skip_counts s ON s.video_id = b.video_id
            ORDER BY b.created_at DESC`
        ).all();
        return rows.map((row) => ({
            videoId: row.video_id,
            title: row.title,
            artist: row.artist,
            thumbnail: row.thumbnail,
            skipCount: row.skip_count,
            createdAt: row.created_at
        }));
    }

    async addToBlacklist(input: string): Promise<BlacklistEntry[]> {
        const videoId = extractVideoId(input);
        if (!videoId) {
            throw new MusicError("That doesn't look like a YouTube or YouTube Music link");
        }
        if (this.isBlacklisted(videoId)) {
            throw new MusicError("That song is already blacklisted");
        }

        const [track] = await this.controller.send({ type: "lookup", videoId });
        if (!track) {
            throw new MusicError("Couldn't find that song");
        }

        this.insertBlacklist(track);
        const queued = this.db.query<QueueRow, [string]>("SELECT * FROM queue_items WHERE video_id = ? AND status = 'pending'").all(videoId);
        for (const item of queued) {
            this.setQueueStatus(item.id, "removed");
        }
        this.notifyChanged();
        if (this.currentPlay?.videoId === videoId) {
            await this.autoSkip("Blacklist");
        }
        return this.listBlacklist();
    }

    async enforceExplicitSetting(): Promise<void> {
        if (getSettings(this.db).allowExplicit) {
            this.notifyChanged();
            return;
        }

        const items = this.db.query<QueueRow, []>("SELECT * FROM queue_items WHERE explicit = 1 AND status IN ('pending', 'sent')").all();
        for (const item of items) {
            this.setQueueStatus(item.id, "removed");
            if (item.status === "sent") {
                try {
                    await this.controller.send({ type: "removeFromQueue", videoId: item.video_id });
                } catch (error) {
                    console.error("Remove from player queue failed:", error);
                }
            }
        }
        this.notifyChanged();

        if (this.currentPlay?.explicit) {
            await this.autoSkip("Explicit");
        }
        await this.pushNextIfNeeded();
    }

    private isExplicitBlocked(explicit: boolean): boolean {
        return explicit && !getSettings(this.db).allowExplicit;
    }

    removeFromBlacklist(videoId: string): BlacklistEntry[] {
        const result = this.db.query("DELETE FROM blacklist WHERE video_id = ?").run(videoId);
        if (result.changes === 0) {
            throw new MusicError("That song is not blacklisted");
        }
        this.db.query("DELETE FROM skip_counts WHERE video_id = ?").run(videoId);
        return this.listBlacklist();
    }

    private isBlacklisted(videoId: string): boolean {
        return this.db.query("SELECT 1 FROM blacklist WHERE video_id = ?").get(videoId) !== null;
    }

    private assertNotBlacklisted(videoId: string): void {
        if (this.isBlacklisted(videoId)) {
            throw new MusicError("That song is blacklisted");
        }
    }

    private insertBlacklist(track: Track): void {
        this.db.query("INSERT OR IGNORE INTO blacklist (video_id, title, artist, thumbnail, created_at) VALUES (?, ?, ?, ?, ?)").run(
            track.videoId, track.title, track.artist, track.thumbnail, this.clock()
        );
    }

    private recordSuccessfulSkip(play: CurrentPlay): void {
        const row = this.db.query<{ skip_count: number }, [string]>(
            "INSERT INTO skip_counts (video_id, skip_count) VALUES (?, 1) ON CONFLICT(video_id) DO UPDATE SET skip_count = skip_count + 1 RETURNING skip_count"
        ).get(play.videoId);
        if (row && row.skip_count >= getSettings(this.db).blacklistSkipCount) {
            this.insertBlacklist(play);
        }
    }

    private async autoSkip(reason: string): Promise<void> {
        const current = this.currentPlay;
        if (!current || current.skipping) {
            return;
        }
        current.skipping = true;
        try {
            await this.controller.send({ type: "skip" });
        } catch (error) {
            current.skipping = false;
            console.error(`${reason} skip failed:`, error);
        }
        this.notifyChanged();
    }

    private startPlay(report: PlayerReport, now: number): void {
        if (this.currentPlay) {
            this.db.query("UPDATE plays SET ended_at = ? WHERE id = ?").run(now, this.currentPlay.id);
        }

        const goldenItem = this.db.query("SELECT 1 FROM queue_items WHERE status = 'sent' AND video_id = ? AND golden = 1").get(report.videoId);
        const golden = goldenItem !== null;

        const row = this.db.query<{ id: number }, [string, string, string, string, number, number, number]>(
            "INSERT INTO plays (video_id, title, artist, thumbnail, started_at, golden, explicit) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id"
        ).get(report.videoId, report.title, report.artist, report.thumbnail, now, golden ? 1 : 0, report.explicit ? 1 : 0);

        if (!row) {
            throw new Error("Failed to record play");
        }

        this.currentPlay = {
            id: row.id,
            videoId: report.videoId,
            title: report.title,
            artist: report.artist,
            thumbnail: report.thumbnail,
            skipping: false,
            golden,
            explicit: report.explicit === true,
            position: report.position,
            duration: report.duration,
            isPaused: report.isPaused,
            reportedAt: now,
            startedAt: now
        };
    }

    private reconcileSentItem(newVideoId: string | null): void {
        const sent = this.db.query<QueueRow, []>("SELECT * FROM queue_items WHERE status = 'sent'").get();
        if (!sent) {
            return;
        }
        if (sent.video_id === newVideoId) {
            this.setQueueStatus(sent.id, "played");
            return;
        }
        if (sent.send_attempts >= MAX_SEND_ATTEMPTS) {
            console.error(`Giving up on queue item ${sent.id} (${sent.video_id}) after ${sent.send_attempts} attempts`);
            this.setQueueStatus(sent.id, "removed");
            return;
        }
        this.setQueueStatus(sent.id, "pending");
    }

    private assertUnderQueueLimit(userId: number): void {
        const limit = getSettings(this.db).maxQueuedPerUser;
        const row = this.db.query<{ total: number }, [number]>("SELECT COUNT(*) AS total FROM queue_items WHERE user_id = ? AND status IN ('pending', 'sent')").get(userId);
        if ((row?.total ?? 0) >= limit) {
            throw new MusicError(`You can only have ${limit} songs in the queue at once`);
        }
    }

    private assertNotDuplicate(videoId: string): void {
        const queued = this.db.query("SELECT 1 FROM queue_items WHERE video_id = ? AND status IN ('pending', 'sent')").get(videoId);
        if (queued) {
            throw new MusicError("That song is already in the queue");
        }

        const settings = getSettings(this.db);
        const since = this.clock() - settings.duplicateWindowHours * HOUR_MS;
        const recentlyPlayed = this.db.query("SELECT 1 FROM plays WHERE video_id = ? AND started_at >= ?").get(videoId, since);
        if (recentlyPlayed) {
            throw new MusicError(`That song was played in the last ${settings.duplicateWindowHours} hours`);
        }
    }

    private listQueue(): QueueItem[] {
        const rows = this.db.query<QueueRow, []>(
            "SELECT * FROM queue_items WHERE status IN ('pending', 'sent') ORDER BY CASE status WHEN 'sent' THEN 0 ELSE 1 END, id"
        ).all();
        return rows.map(toQueueItem);
    }

    private setQueueStatus(itemId: number, status: QueueStatus): void {
        this.db.query("UPDATE queue_items SET status = ? WHERE id = ?").run(status, itemId);
    }

    private voteSecondsLeft(current: CurrentPlay, windowSeconds: number): number {
        const elapsedSeconds = (this.clock() - current.startedAt) / 1000;
        return Math.max(0, windowSeconds - elapsedSeconds);
    }

    private countVotesForPlay(playId: number): number {
        const row = this.db.query<{ total: number }, [number]>("SELECT COUNT(*) AS total FROM votes WHERE play_id = ?").get(playId);
        return row?.total ?? 0;
    }

    private countVotesForUserToday(userId: number): number {
        const today = nzDate(this.clock());
        const row = this.db.query<{ total: number }, [number, string]>("SELECT COUNT(*) AS total FROM votes WHERE user_id = ? AND nz_date = ?").get(userId, today);
        return row?.total ?? 0;
    }
}
