import { randomUUID } from "node:crypto";
import { canJoinEventGroup, type ClusterableReaderItem } from "./content-clustering";
import { canJoinEventStory } from "./event-changes";

export interface EventCandidate extends ClusterableReaderItem { eventId?: string; manual?: boolean }

/** Existing identities, including manual assignments, are never changed by automatic refresh. */
export function planEventAssignments(candidates: EventCandidate[]): Array<{ itemId: string; eventId: string; title: string }> {
  type Group = { id: string; members: EventCandidate[]; earliest: EventCandidate };
  const groups = new Map<string, Group>();
  function append(id: string, item: EventCandidate) {
    let group = groups.get(id);
    if (!group) {
      group = { id, members: [], earliest: item };
      groups.set(id, group);
    }
    group.members.push(item);
    if (item.date.localeCompare(group.earliest.date) < 0) group.earliest = item;
    return group;
  }
  for (const item of candidates) {
    if (item.eventId) append(item.eventId, item);
  }
  // Preserve insertion order and prioritize an occurrence over any story.
  // Maintain the oldest member as groups grow instead of sorting every time.
  function findMatch(item: EventCandidate) {
    for (const group of groups.values()) {
      if (canJoinEventGroup(group.members, item)) return group;
    }
    for (const group of groups.values()) {
      if (canJoinEventStory(group.earliest, item)) return group;
    }
  }
  const assignments: Array<{ itemId: string; eventId: string; title: string }> = [];
  const pending = candidates.filter(item => !item.eventId).sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  for (const item of pending) {
    const group = append(findMatch(item)?.id ?? randomUUID(), item);
    assignments.push({ itemId: item.id, eventId: group.id, title: group.members[0].title });
  }
  return assignments;
}
