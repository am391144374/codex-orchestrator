import { lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
function missing(error) {
    return error.code === "ENOENT";
}
function statIfPresent(name) {
    try {
        return statSync(name, { bigint: true });
    }
    catch (error) {
        if (!missing(error))
            throw error;
    }
}
function sameIdentity(a, b) {
    return !!b && a.dev === b.dev && a.ino === b.ino;
}
export function samePath(a, b) {
    if (a === b)
        return true;
    const first = statIfPresent(a);
    return !!first && sameIdentity(first, statIfPresent(b));
}
function caseVariant(name) {
    const index = name.search(/[a-z]/i);
    if (index === -1)
        return undefined;
    const letter = name[index];
    const flipped = letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase();
    return name.slice(0, index) + flipped + name.slice(index + 1);
}
function ignoresCase(directory, allowParentFallback) {
    // Probe existing entries rather than assuming sensitivity from the operating system.
    const names = new Set(readdirSync(directory));
    for (const name of names) {
        const variant = caseVariant(name);
        if (!variant)
            continue;
        if (names.has(variant))
            return false;
        const original = lstatSync(path.join(directory, name), { bigint: true });
        try {
            return sameIdentity(original, lstatSync(path.join(directory, variant), { bigint: true }));
        }
        catch (error) {
            if (missing(error))
                return false;
            throw error;
        }
    }
    if (!allowParentFallback)
        return false;
    const variant = caseVariant(path.basename(directory));
    return !!variant && samePath(directory, path.join(path.dirname(directory), variant));
}
function* ancestors(absolute) {
    let name = absolute;
    let tail = [];
    while (true) {
        yield { name, tail };
        const parent = path.dirname(name);
        if (parent === name)
            return;
        tail = [path.basename(name), ...tail];
        name = parent;
    }
}
export function isPathWithinRoot(target, root, { allowParentFallback = true } = {}) {
    const absoluteTarget = path.resolve(target);
    const absoluteRoot = path.resolve(root);
    const relative = path.relative(absoluteRoot, absoluteTarget);
    if (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep) &&
        (process.platform !== "win32" || path.join(absoluteRoot, relative) === absoluteTarget))
        return true;
    // Compare existing ancestor identities even when realpath returns an alias spelling.
    for (const base of ancestors(absoluteRoot)) {
        const identity = statIfPresent(base.name);
        if (!identity)
            continue;
        for (const candidate of ancestors(absoluteTarget)) {
            if (candidate.tail.length < base.tail.length || !sameIdentity(identity, statIfPresent(candidate.name)))
                continue;
            if (base.tail.every((part, index) => part === candidate.tail[index]))
                return true;
            if (base.tail.every((part, index) => part.toLowerCase() === candidate.tail[index].toLowerCase()) &&
                ignoresCase(candidate.name, allowParentFallback))
                return true;
        }
        break;
    }
    return false;
}
export function resolvePathWithMissingTail(input, cwd = process.cwd()) {
    const absolute = path.isAbsolute(input) ? input : path.resolve(cwd) + path.sep + input;
    const split = (value) => value.split(process.platform === "win32" ? /[\\/]/ : "/");
    let current = path.parse(absolute).root;
    let parts = split(absolute.slice(current.length));
    let links = 0;
    while (parts.length) {
        const part = parts.shift();
        if (!part || part === ".")
            continue;
        if (part === "..") {
            current = path.dirname(current);
            continue;
        }
        const name = path.join(current, part);
        let isLink;
        try {
            isLink = lstatSync(name).isSymbolicLink();
        }
        catch (error) {
            if (!missing(error))
                throw error;
            current = name;
            continue;
        }
        if (!isLink) {
            current = realpathSync.native(name);
            continue;
        }
        if (++links > 40)
            throw new Error("Too many symbolic links");
        const link = readlinkSync(name);
        if (path.isAbsolute(link))
            current = path.parse(link).root;
        parts = [...split(path.isAbsolute(link) ? link.slice(current.length) : link), ...parts];
    }
    return current;
}
