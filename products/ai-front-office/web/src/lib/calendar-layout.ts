/**
 * Day and Week: where each visit's block sits, so no block hides another. A block normally runs `span` minutes;
 * one that would run into the next visit ends where that visit starts, as long as it keeps `minSpan` minutes (room
 * for its time and name). Visits closer than that share the column side by side, Google Calendar style.
 * Input: start minutes, sorted. Output, in the same order: start/end minutes, the lane among `lanes`, and the
 * `group` of blocks that share the column (a phone's week shows a group as one block: its lanes would be slivers).
 */
export interface VisitSlot { start: number; end: number; lane: number; lanes: number; group: number }

/**
 * The shortest block that still shows its time and the caller's name: 50 minutes is 50/60 x 52px - 3 = 40px, and the
 * two lines need 39px (8px padding, 15px, 16.25px). At 45 minutes (36px) the name was cut off.
 */
export const VISIT_MIN_SPAN = 50

export function layoutVisits(starts: number[], span: number, minSpan: number): VisitSlot[] {
  const slots: VisitSlot[] = starts.map((start, index) => {
    const next = starts.slice(index + 1).find((later) => later > start)
    const end = next !== undefined && next < start + span && next - start >= minSpan ? next : start + span
    return { start, end, lane: 0, lanes: 1, group: 0 }
  })
  // Lanes: a group runs while blocks still overlap; each block takes the first lane free at its start.
  let group: VisitSlot[] = []
  let laneEnds: number[] = []
  let groups = 0
  const close = () => { for (const slot of group) { slot.lanes = laneEnds.length; slot.group = groups } if (group.length) groups += 1; group = []; laneEnds = [] }
  for (const slot of slots) {
    if (group.length && slot.start >= Math.max(...group.map((item) => item.end))) close()
    const free = laneEnds.findIndex((end) => end <= slot.start)
    slot.lane = free === -1 ? laneEnds.length : free
    laneEnds[slot.lane] = slot.end
    group.push(slot)
  }
  close()
  return slots
}

/**
 * Where Day and Week open in their midnight-to-midnight grid, in minutes from midnight (walk 12). Half an hour above
 * the first visit in view, however late it is: at 11 PM the grid used to open on the red line and hide that morning's
 * visits, and a week looked empty. On today with that visit still ahead, an hour above now when both fit in the frame
 * (`viewMinutes`, the minutes the frame shows), so the red line shows with what's next. With no visit in view: an hour
 * above now on today, else 7 AM.
 */
export function openingMinutes(input: { hasToday: boolean; nowMinutes: number; visitMinutes: number[]; viewMinutes?: number }): number {
  const aboveNow = Math.max(0, input.nowMinutes - 60)
  if (!input.visitMinutes.length) return input.hasToday ? aboveNow : 7 * 60
  const first = Math.min(...input.visitMinutes)
  if (input.hasToday && input.nowMinutes < first && first + 60 - aboveNow <= (input.viewMinutes ?? 0)) return aboveNow
  return Math.max(0, first - 30)
}

/**
 * The visits a scrolled frame hides, above and below it: the Day and Week grids say "2 more visits below" so a visit
 * outside the frame is never mistaken for none. `tops` are the visits' top edges and `top`/`height` the frame's
 * scroll window, all in pixels; a visit counts as shown once `peek` pixels of it are in view.
 */
export function hiddenVisits(tops: number[], top: number, height: number, peek = 20): { above: number[]; below: number[] } {
  return {
    above: tops.filter((y) => y + peek <= top).sort((a, b) => b - a),
    below: tops.filter((y) => y + peek > top + height).sort((a, b) => a - b),
  }
}

/**
 * Computer: where an open visit's panel sits so the calendar's controls and the opened visit stay in view (walk 12:
 * at 1280px the panel covered Thu to Sat, the Day/Week/Month control and the "more visits below" pill). The panel
 * starts `gap` below the controls (`controlsBottom`, from the window's top), or at the top once they scroll away, and
 * the grid ends `gap` left of it: `right` is how much the grid gives up on its right (the calendar's right edge is
 * `calendarRight`). All in pixels.
 */
export function panelRoom(input: { controlsBottom: number; calendarRight: number; viewportWidth: number; panelWidth: number; gap?: number }): { top: number; right: number } {
  const gap = input.gap ?? 16
  return {
    top: Math.max(0, Math.round(input.controlsBottom + gap)),
    right: Math.max(0, Math.round(input.calendarRight - (input.viewportWidth - input.panelWidth - gap))),
  }
}

/**
 * A week beside the open panel scrolls sideways: where to scroll so the opened visit's day is in view, past the hours
 * column on the left (`gutter`), or null when it already is. Pixels, from the grid's left edge.
 */
export function scrollToShow(column: { left: number; width: number }, frame: { scrollLeft: number; width: number; gutter: number }): number | null {
  if (column.left < frame.scrollLeft + frame.gutter) return Math.max(0, column.left - frame.gutter)
  if (column.left + column.width > frame.scrollLeft + frame.width) return column.left + column.width - frame.width
  return null
}
