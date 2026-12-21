// A human reader's selection and read marks never acknowledge posts on behalf of an agent.
import { Markdown, stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { getMarkdownTheme, theme } from "../../modes/interactive/theme/theme.ts";
import type { SwarmPost } from "./swarm-board.ts";
import { sequenceSteps } from "./swarm-sequence.ts";
import type { SwarmSnapshot } from "./swarm-view.ts";

type Listing = {
	post: SwarmPost;
	author: string;
	channel: string;
	event: string;
	targets: string[];
	summary: string;
	time: string;
};

function plain(text: string): string {
	return stripTerminalSequences(text)
		.replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ")
		.trim();
}

function matches(item: Listing, word: string): boolean {
	if (word.startsWith("@")) return item.author === word.slice(1) || item.targets.includes(word.slice(1));
	if (word.startsWith("#")) return item.channel === word.slice(1) || String(item.post.seq) === word.slice(1);
	if (word.startsWith(":")) return item.event.toLowerCase() === word.slice(1);
	return item.summary.toLowerCase().includes(word);
}

/** Keeps selection stable across refreshes, including when the user is reading a filtered subset. */
export class SwarmReader {
	private last?: SwarmPost;
	private listing: Listing[] = [];
	private filtered: Listing[] = [];
	private lastQuery = "";
	private readonly seen: Set<number>;
	private markdown?: { post: SwarmPost; value: Markdown };
	private selected?: number;
	private replay = false;
	private unread = 0;
	query = "";
	follow = true;
	index = 0;
	messageTop = 0;

	constructor(seen: Set<number>) {
		this.seen = seen;
	}

	invalidate(): void {
		this.markdown = undefined;
	}

	update(posts: readonly SwarmPost[], targets: SwarmSnapshot["targets"], replay: boolean): void {
		const last = posts.at(-1);
		const changed = last !== this.last;
		if (changed) {
			this.last = last;
			const steps = new Map(sequenceSteps(posts, targets).steps.map((step) => [step.seq, step]));
			this.listing = posts.map((post) => {
				const step = steps.get(post.seq);
				const time = new Date(post.time);
				return {
					post,
					author: plain(post.agent),
					channel: plain(post.channel ?? "main"),
					event: step?.label ?? (post.kind === "control" ? "Channel" : "Post"),
					targets: step?.to ?? [],
					summary: plain(post.text.replace(/^[ \t]*Screenshot:.*$/gm, "")),
					time: Number.isFinite(time.getTime())
						? `${String(time.getHours()).padStart(2, "0")}:${String(time.getMinutes()).padStart(2, "0")}`
						: "--:--",
				};
			});
		}
		if (!changed && this.query === this.lastQuery && this.replay === replay) return;
		this.replay = replay;
		this.lastQuery = this.query;
		const words = this.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
		this.filtered = words.length
			? this.listing.filter((item) => words.every((word) => matches(item, word)))
			: this.listing;
		this.unread = this.filtered.reduce((n, item) => n + Number(!this.seen.has(item.post.seq)), 0);
		const current = this.filtered.findIndex((item) => item.post.seq === this.selected);
		this.choose(replay || this.follow ? this.filtered.length - 1 : Math.max(0, current));
	}

	private choose(index: number): void {
		this.index = Math.max(0, Math.min(index, this.filtered.length - 1));
		const post = this.filtered[this.index]?.post;
		if (post?.seq !== this.selected) this.messageTop = 0;
		this.selected = post?.seq;
	}

	select(index: number): void {
		this.follow = false;
		this.choose(index);
	}

	toggleFollow(): void {
		this.follow = !this.follow;
		if (this.follow) this.choose(this.filtered.length - 1);
	}

	get count(): number {
		return this.filtered.length;
	}

	status(width: number): string {
		const filter = this.query ? ` · ${plain(this.query)}` : "";
		if (filter && width < 52) return `${this.count}/${this.listing.length}${filter} · ${this.unread} unread`;
		return `${this.count}${this.query ? `/${this.listing.length}` : ""} · ${this.unread} unread${filter}`;
	}

	get title(): string {
		const item = this.filtered[this.index];
		return item ? `#${item.post.seq} @${item.author} · ${item.time} · #${item.channel} · ${item.event}` : "";
	}

	/** Mark only an actually displayed detail as read. Historical replay is read-only. */
	acknowledge(): void {
		if (!this.replay && this.selected !== undefined && !this.seen.has(this.selected)) {
			this.seen.add(this.selected);
			this.unread--;
		}
	}

	row(index: number, width: number): string {
		const item = this.filtered[index];
		if (!item) return theme.fg("muted", this.query ? "No matching posts" : "No posts yet");
		const selected = index === this.index;
		const mark = selected ? "›" : this.seen.has(item.post.seq) ? " " : "•";
		const seq = `#${item.post.seq}`.padEnd(String(this.last?.seq).length + 1);
		const clock = width >= 52 ? ` ${item.time}` : "";
		const column = Math.min(20, Math.max(8, Math.floor(width / 5)));
		const author = truncateToWidth(`@${item.author}`, column, "…");
		const who = `${author}${" ".repeat(column - visibleWidth(author))}`;
		const topic = item.channel !== "main" && width >= 76 ? `#${item.channel} ` : "";
		const prefix = `${mark} ${seq}${clock} ${who} `;
		const summary = truncateToWidth(topic + item.summary, Math.max(1, width - visibleWidth(prefix)), "…");
		const body = summary.replace(
			/(^|\s)(@#?[a-z][\w-]*)/gi,
			(_match, space: string, name: string) => space + theme.fg("accent", name),
		);
		const row = theme.fg(selected ? "accent" : "muted", prefix) + body;
		return selected
			? theme.bg("selectedBg", theme.bold(row) + " ".repeat(Math.max(0, width - visibleWidth(row))))
			: row;
	}

	detail(width: number): readonly string[] {
		const post = this.filtered[this.index]?.post;
		if (!post) return [];
		if (this.markdown?.post !== post) {
			// Board text is untrusted. Keep Markdown formatting but never emit terminal hyperlinks or open resources.
			const source = stripTerminalSequences(post.text)
				.replace(/^[ \t]*Screenshot:.*$/gm, "")
				.replace(/\r\n?/g, "\n")
				.replace(/(?![\n\t])[\p{Cc}\p{Bidi_Control}]/gu, " ")
				.trim();
			const value = new Markdown(source || "See Board for the original post.", 0, 0, {
				...getMarkdownTheme(),
				resolveLink: () => undefined,
			});
			this.markdown = { post, value };
		}
		return this.markdown.value.render(Math.max(1, width));
	}
}
