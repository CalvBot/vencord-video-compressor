/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// /share <link>: posts the video, GIF or images behind a link as files, so they play in
// Discord itself and stay when the post is gone. Posts on X and pins on Pinterest are fetched
// directly; anything else (YouTube, TikTok, Instagram, Reddit, Twitch clips...) with yt-dlp.
// A video too big to upload opens the trim and compress window; /shareedit always opens it.

import { ApplicationCommandInputType, ApplicationCommandOptionType, findOption, sendBotMessage } from "@api/Commands";
import { Command } from "@vencord/discord-types";
import { updateMessage } from "@api/MessageUpdater";
import { Logger } from "@utils/Logger";
import { PluginNative } from "@utils/types";
import { Channel } from "@vencord/discord-types";
import { DraftType, FluxDispatcher, UploadHandler } from "@webpack/common";

import { openCompressModal } from "./CompressModal";
import { getUploadLimit, isVideo, MB } from "./limits";
import { settings } from "./settings";

const logger = new Logger("VideoCompressor");
const Native = VencordNative.pluginHelpers.VideoCompressor as PluginNative<typeof import("./native")>;
const CHUNK = 8 * MB;

/** The post id in a link to X (x.com, twitter.com and the embed-fixing copies), or a bare id */
function postId(link: string) {
    return /(?:^|\/status(?:es)?\/)(\d{5,20})(?:\D|$)/.exec(link)?.[1];
}

/** A link to Pinterest: pinterest.com and its country sites, or a pin.it short link */
function isPin(link: string) {
    return /^(?:https?:\/\/)?(?:[\w-]+\.)*(?:pinterest\.[a-z.]+|pin\.it)\//i.test(link);
}

/** A link to X or one of the sites that fix its embeds */
function isX(link: string) {
    return /^(?:https?:\/\/)?(?:[\w-]+\.)*(?:x|twitter|fxtwitter|vxtwitter|fixupx|fixvx)\.com\//i.test(link) || /^\d{5,20}$/.test(link);
}

/** Posts the files: at once, or into the message box, as set */
function upload(files: File[], channel: Channel) {
    if (!files.length) return;
    // requireConfirm:false is Discord's instant-upload path, which sends with its own progress bar.
    // A video over the limit is caught on the way and opens the compress window.
    (UploadHandler.promptToUpload as any)(files, channel, DraftType.ChannelMessage,
        settings.store.sendRightAway ? { requireConfirm: false } : undefined);
}

/** The files of a post on X or a pin on Pinterest */
async function directFiles(link: string): Promise<File[]> {
    const media = isPin(link) ? await Native.findPinMedia(link) : await Native.findMedia(postId(link)!);
    if (!media.length) throw new Error("That post has no video, GIF or image.");
    const files: File[] = [];
    for (const m of media) {
        const got = await Native.download(m.url, m.gif && settings.store.realGifs, settings.store.ffmpegPath);
        files.push(got.gif
            ? new File([got.data as Uint8Array<ArrayBuffer>], m.name.replace(/[.]mp4$/, ".gif"), { type: "image/gif" })
            : new File([got.data as Uint8Array<ArrayBuffer>], m.name, { type: m.type }));
    }
    return files;
}

function errText(e: unknown) {
    return String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
}

/** A bar out of block characters: "██████░░░░ 60%" */
function bar(percent: number) {
    const full = Math.round(percent / 10);
    return `\`${"█".repeat(full)}${"░".repeat(10 - full)}\` ${percent}%`;
}

/** What a progress line from native.ts reads as: "video 42%", "audio 90%", "merge" or "" */
function progressText(p: string) {
    const m = /^(video|audio) (\d+)%$/.exec(p);
    if (m) return `Downloading the ${m[1]} ${bar(+m[2])}`;
    if (p === "merge") return "Putting the video together…";
    return "Downloading the video…";
}

let jobs = 0;

async function share(link: string, edit: boolean, channel: Channel) {
    const say = (content: string) => sendBotMessage(channel.id, { content });
    const limit = getUploadLimit(channel).bytes;

    // One status message, updated in place and removed when the file is ready
    const status = say("Getting the post…");
    const setStatus = (content: string) => status.content !== content && updateMessage(channel.id, status.id, { content });
    const clearStatus = () => FluxDispatcher.dispatch({ type: "MESSAGE_DELETE", channelId: channel.id, id: status.id, mlDeleted: true });

    try {
        if (postId(link) && isX(link) || isPin(link)) {
            let files: File[] | null = null;
            try {
                files = await directFiles(link);
            } catch (e) {
                // X sometimes refuses the direct fetch (error 403); yt-dlp can still get the video
                if (!isX(link) || !/^https?:\/\//i.test(link)) throw e;
                logger.warn("Direct fetch failed, trying yt-dlp", link, errText(e));
            }
            if (files) {
                clearStatus();
                const toEdit = edit ? files.filter(isVideo) : [];
                upload(files.filter(f => !toEdit.includes(f)), channel);
                toEdit.forEach(f => openCompressModal(f, channel));
                return;
            }
        }

        if (!/^https?:\/\//i.test(link)) throw new Error("That isn't a link.");
        setStatus("Downloading the video…");
        const job = `share-${Date.now()}-${++jobs}`;
        const poll = setInterval(() => Native.ytDlpProgress(job).then(p => setStatus(progressText(p)), () => { }), 500);
        let got: Awaited<ReturnType<typeof Native.fetchWithYtDlp>>;
        try {
            got = await Native.fetchWithYtDlp(link, settings.store.ffmpegPath, settings.store.shareCookies, job);
        } finally {
            clearInterval(poll);
        }
        let handedToWindow = false;
        try {
            const parts: BlobPart[] = [];
            for (let off = 0; off < got.size; off += CHUNK)
                parts.push(await Native.readChunk(got.id, off, Math.min(CHUNK, got.size - off)) as Uint8Array<ArrayBuffer>);
            const file = new File(parts, got.name, { type: "video/mp4" });
            clearStatus();
            if (edit || file.size > limit) {
                handedToWindow = true;
                openCompressModal(file, channel, got.id);
            } else upload([file], channel);
        } finally {
            if (!handedToWindow) Native.deleteFile(got.id);
        }
    } catch (e) {
        clearStatus();
        throw e;
    }
}

function command(name: string, description: string, edit: boolean): Command {
    return {
        name,
        description,
        inputType: ApplicationCommandInputType.BUILT_IN,
        options: [{
            name: "link",
            description: "Link to the post or video",
            type: ApplicationCommandOptionType.STRING,
            required: true,
        }],
        execute: (opts, ctx) => {
            const link = findOption(opts, "link", "").trim();
            // After the command has finished: Discord clears the message box then, attachments included
            setTimeout(() => share(link, edit, ctx.channel).catch(e => {
                logger.error("Could not share", link, e);
                sendBotMessage(ctx.channel.id, { content: errText(e) });
            }), 0);
        },
    };
}

export const shareCommands = [
    command("share", "Post the video, GIF or images behind a link (X, Pinterest, YouTube, TikTok, Instagram, Reddit...) as files", false),
    command("shareedit", "Like /share, but open the trim and compress window for the video first", true),
];
