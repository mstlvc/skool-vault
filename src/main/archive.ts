import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'fs'
import { basename, join, relative, sep } from 'path'
import type { ClassroomArchive, CommunityArchive, GroupArchive, GroupInfo, LibraryEntry, LibraryProblem, Lesson, Section } from '../shared/types'
import { withLessonPosts } from './pinned'
import { getSettings } from './settings'

/**
 * A community's folder. `slug` is its path inside the library ("my-community", or
 * "Skool Vault/my-community" for a folder unzipped one level too deep), not the Skool name.
 */
export const groupDir = (slug: string) => join(getSettings().libraryDir, ...slug.split('/'))

/** Parse a JSON file; null when it is missing or unreadable. Accepts a byte-order mark (Windows editors add one). */
function parseFile<T>(path: string): T | null {
  if (!existsSync(path)) return null
  return JSON.parse(readFileSync(path, 'utf8').replace(/^﻿/, ''))
}

export function readJson<T>(path: string, fallback: T): T {
  try {
    return parseFile<T>(path) ?? fallback
  } catch {
    return fallback
  }
}

/** Atomic write so a crash never leaves half a JSON file. */
export function writeJson(path: string, data: unknown) {
  mkdirSync(join(path, '..'), { recursive: true })
  const tmp = path + '.tmp'
  writeFileSync(tmp, JSON.stringify(data, null, 1))
  renameSync(tmp, path)
}

const DATA_FILES = ['group.json', 'classroom.json', 'community.json']
const hasData = (dir: string) => DATA_FILES.some((f) => existsSync(join(dir, f)))

export function loadGroup(slug: string): GroupArchive | null {
  const dir = groupDir(slug)
  if (!hasData(dir)) return null
  // throws on a damaged file, so the library can say which one
  const saved = parseFile<Partial<GroupInfo>>(join(dir, 'group.json'))
  const classroom = parseFile<ClassroomArchive>(join(dir, 'classroom.json')) || { courses: [] }
  const community = parseFile<CommunityArchive>(join(dir, 'community.json')) || { categories: [], posts: [] }
  classroom.courses = Array.isArray(classroom.courses) ? classroom.courses : []
  community.posts = Array.isArray(community.posts) ? community.posts : []
  community.categories = Array.isArray(community.categories) ? community.categories : []
  const folder = basename(dir)
  let updatedAt = saved?.updatedAt
  if (!updatedAt) {
    try {
      updatedAt = statSync(join(dir, DATA_FILES.find((f) => existsSync(join(dir, f)))!)).mtime.toISOString()
    } catch {
      updatedAt = new Date(0).toISOString()
    }
  }
  // The folder decides where its files are served from; missing fields fall back to the folder.
  const group: GroupInfo = {
    id: saved?.id || folder,
    name: saved?.name || folder,
    description: saved?.description || '',
    color: saved?.color || '#26323e',
    logo: saved?.logo ?? null,
    cover: saved?.cover ?? null,
    url: saved?.url || (saved?.slug ? `https://www.skool.com/${saved.slug}` : ''),
    memberCount: saved?.memberCount,
    updatedAt,
    slug
  }
  return { group, classroom, community: withLessonPosts(dir, classroom, community) }
}

export const lessonsOf = (items: (Section | Lesson)[]): Lesson[] =>
  (items || []).flatMap((i) => (i.type === 'set' ? i.items || [] : [i]))

/**
 * Community folders in the library: right inside it, or one level deeper
 * (a shared "Skool Vault" folder unzipped into the library). Hidden and "_" folders are skipped.
 */
function scanLibrary(): { slugs: string[]; others: string[] } {
  const root = getSettings().libraryDir
  const slugs: string[] = []
  const others: string[] = []
  if (!existsSync(root)) return { slugs, others }
  const subdirs = (dir: string) => {
    try {
      return readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && !/^[._]/.test(d.name)).map((d) => join(dir, d.name))
    } catch {
      return []
    }
  }
  const slugOf = (dir: string) => relative(root, dir).split(sep).join('/')
  for (const dir of subdirs(root)) {
    if (hasData(dir)) slugs.push(slugOf(dir))
    else {
      const inner = subdirs(dir).filter(hasData)
      if (inner.length) slugs.push(...inner.map(slugOf))
      else others.push(slugOf(dir))
    }
  }
  return { slugs, others }
}

function entryFor(slug: string): LibraryEntry | null {
  const g = loadGroup(slug)
  if (!g) return null
  const lessons = g.classroom.courses.flatMap((c) => lessonsOf(c.items))
  return {
    slug,
    name: g.group.name,
    logo: g.group.logo,
    cover: g.group.cover,
    courses: g.classroom.courses.length,
    lessons: lessons.length,
    posts: g.community.posts.length,
    videos:
      lessons.filter((l) => l?.video?.file).length +
      g.community.posts.reduce((n, p) => n + (p.videos || []).filter((v) => v?.file).length, 0),
    updatedAt: g.group.updatedAt
  }
}

/** Every community in the library. One damaged folder never hides the others. */
export function listLibrary(): LibraryEntry[] {
  const out: LibraryEntry[] = []
  for (const slug of scanLibrary().slugs) {
    try {
      const e = entryFor(slug)
      if (e) out.push(e)
    } catch {
      /* reported by libraryProblems */
    }
  }
  return out.sort((a, b) => String(a.name).localeCompare(String(b.name)))
}

/** Folders in the library that aren't shown, and why, so the Library page can say so. */
export function libraryProblems(): LibraryProblem[] {
  const { slugs, others } = scanLibrary()
  const problems: LibraryProblem[] = others.map((folder) => ({
    folder,
    reason: 'No Skool Vault data in this folder (group.json, classroom.json or community.json)'
  }))
  for (const slug of slugs) {
    try {
      entryFor(slug)
    } catch (e: any) {
      const file = DATA_FILES.find((f) => {
        try {
          parseFile(join(groupDir(slug), f))
          return false
        } catch {
          return true
        }
      })
      problems.push({ folder: slug, reason: file ? `${file} is damaged and can't be read` : `Couldn't be read (${e?.message || e})` })
    }
  }
  return problems
}
