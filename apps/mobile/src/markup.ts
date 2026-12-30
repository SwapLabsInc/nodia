import { h } from './dom'

type Nodes = (Node | string)[]

// What a workspace wrote out because it would have hidden, reordered or faked something.
const written = /(⟨U\+[0-9A-F]{4,6}⟩)/
// Text as it is, in text nodes, with whatever was written out made to stand out.
export const plain = (text: string): Nodes =>
  text.split(written).map((part, i) => (i % 2 ? h('mark', {}, part) : part))

// Code, bold and links inside a line. Every length has an end, and code begins only where a run of
// one to three backticks does, so that no text can keep a phone busy.
const marks =
  /(?<!`)(`{1,3})(?!`)([^`\n]{1,2000}?)(?<!`)\1(?!`)|\*\*(?=\S)(.{1,2000}?)\*\*|!?\[([^\]\n]{1,500})\]\(([^)\s]{1,2000})\)/g
// A link is its words and its address, and nothing that could be pressed.
function inline(text: string): Nodes {
  const out: Nodes = []
  let at = 0
  for (const found of text.matchAll(marks)) {
    const [all, , code, bold, words, address] = found
    out.push(...plain(text.slice(at, found.index)))
    at = found.index + all.length
    if (code !== undefined) out.push(h('code', {}, ...plain(code)))
    else if (bold !== undefined) out.push(h('strong', {}, ...inline(bold)))
    else out.push(...plain(words === address ? address : `${words} (${address})`))
  }
  return [...out, ...plain(text.slice(at))]
}

const fence = /^\s*(`{3,}|~{3,})/
const item = /^(\s*)(?:[-*+]|(\d{1,9})[.)])\s+(.*)$/
const heading = /^(#{1,6})\s+(.*)$/
const rule = /^\s*([-*_])(\s*\1){2,}\s*$/

// Paragraphs, headings, lists and code as an agent writes them. Whatever else it writes stays the
// text it is. Only elements made here and text nodes come out: nothing in a message can become
// markup, be fetched or be opened.
export function markup(text: string): Nodes {
  const out: Nodes = []
  const lines = text.split('\n')
  let paragraph: string[] = []
  // The lists that are open, the innermost last, each with how far its items are indented.
  let lists: { indent: number; element: HTMLElement }[] = []
  const flush = () => {
    if (paragraph.length) out.push(h('p', {}, ...inline(paragraph.join('\n'))))
    paragraph = []
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const fenced = fence.exec(line)
    const listed = item.exec(line)
    const headed = heading.exec(line)
    if (fenced) {
      flush()
      lists = []
      // Code that is never closed goes on to the end.
      let end = i + 1
      while (end < lines.length && !lines[end].trim().startsWith(fenced[1])) end++
      // Whatever else stands on the two lines of the fence is text like any other, and is shown:
      // nothing of a message is left out.
      const [before, after] = [line, lines[end] ?? ''].map((l) => l.replace(/^\s*[`~]+/, '').trim())
      out.push(
        h(
          'pre',
          {},
          before && h('span', { class: 'label' }, ...plain(before + '\n')),
          h('code', {}, ...plain(lines.slice(i + 1, end).join('\n')))
        )
      )
      if (after) paragraph.push(after)
      i = end
    } else if (rule.test(line)) {
      flush()
      lists = []
      out.push(h('hr'))
    } else if (listed) {
      flush()
      const [, space, number, words] = listed
      while (lists.length && lists.at(-1)!.indent > space.length) lists.pop()
      let list = lists.at(-1)
      if (!list || list.indent < space.length) {
        const element = number ? h('ol', { attrs: { start: number } }) : h('ul')
        // A list inside a list belongs to the item above it.
        const parent = list?.element.lastElementChild
        if (parent) parent.append(element)
        else out.push(element)
        lists.push((list = { indent: space.length, element }))
      }
      list.element.append(h('li', {}, ...inline(words)))
    } else if (!line.trim()) flush()
    else if (headed) {
      flush()
      lists = []
      out.push(h(headed[1].length < 3 ? 'h3' : 'h4', {}, ...inline(headed[2])))
    } else if (lists.length && /^\s/.test(line))
      // An indented line under an item goes on with it.
      lists.at(-1)!.element.lastElementChild!.append(' ', ...inline(line.trim()))
    else {
      lists = []
      paragraph.push(line)
    }
  }
  flush()
  return out
}
