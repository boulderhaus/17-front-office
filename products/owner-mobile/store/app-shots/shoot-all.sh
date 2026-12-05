#!/bin/sh
# Every owner-app screen the store cards use, from seed-server.ts (start it first, from products/ai-front-office:
# node --import tsx ../owner-mobile/store/app-shots/seed-server.ts). Phone screens are 402x830 pt (the 874 pt display
# less the 59 pt status bar the cards draw, and a little more so the screen never ends short) from a real simulator screen (raw/jobs.png). Tall shots are for callouts.
# The made-up shop's line isn't connected, so "Setting up your line" is hidden; a live shop's Calls page has no such card.
set -eu
cd "$(dirname "$0")/../../../ai-front-office"
SHOOT=../owner-mobile/store/app-shots/shoot.mjs
MARIA=/app/calls/00000001-0000-4000-8000-000000000000
KEVIN=/app/calls/00000022-0000-4000-8000-000000000000
HIDE_LINE='for (const el of document.querySelectorAll("a,button,section,div")) { if (/^Setting up your line/.test(el.textContent.trim()) && el.getBoundingClientRect().height < 200 && el.getBoundingClientRect().height > 60) { el.style.display = "none"; break } }'
# Brock 12-05: all seven Booked jobs listed ("Show all 7" tapped), each with a Booked pill. The pill is the app's own
# ToneBadge ("good" tone, the classes components/app/bits.tsx gives it, at the size jobs.tsx uses for row badges).
PILLS='const all = [...document.querySelectorAll("button")].find((b) => /^Show all/.test(b.textContent.trim())); if (all) all.click(); await new Promise((r) => setTimeout(r, 400)); for (const a of document.querySelectorAll("a[data-open]")) a.insertAdjacentHTML("afterend", "<span class=\"inline-flex shrink-0 items-center rounded-md font-semibold whitespace-nowrap ring-1 ring-inset bg-emerald-100 text-emerald-800 ring-emerald-300 h-5.5 px-1.5 text-xs\">Booked</span>"); "ok"'
STEP3='const li = [...document.querySelectorAll("#call-steps li")].find((l) => l.textContent.includes("Name, number and problem")); window.scrollTo(0, li.getBoundingClientRect().top + scrollY - 56 - 14)'
# The call screen (03): the hint under the buttons hidden, so the whole details table shows above the transcript callout.
HINT='for (const el of document.querySelectorAll("p")) if (/^Calls \(/.test(el.textContent)) el.style.display = "none"'
# The job's own card for the Jobs callout: the call page without its buttons and their hint line, and without the
# Phone, Called, Length and Outcome rows (its Booked badge says the outcome): where, what, and the visit.
COMPACT='for (const el of document.querySelectorAll("p")) if (/^Calls \(/.test(el.textContent)) { el.previousElementSibling && (el.previousElementSibling.style.display = "none"); el.style.display = "none" }; for (const dt of document.querySelectorAll("dl dt")) if (/^(Phone|Called|Length|Outcome)$/.test(dt.textContent.trim())) dt.parentElement.style.display = "none"; const d = document.querySelector("dl").getBoundingClientRect(); JSON.stringify([d.left * 3, (d.top + scrollY) * 3, d.width * 3, d.height * 3])'
# The transcript callout: the call's own transcript card from Maria's address on (the lines before the booking hidden).
LATER='const section = [...document.querySelectorAll("section")].find((s) => s.textContent.startsWith("Call transcript")); const items = section.querySelectorAll("li"); for (let i = 0; i < 4; i++) items[i].style.display = "none"; const r = section.getBoundingClientRect(); JSON.stringify([r.left * 3, (r.top + scrollY) * 3, r.width * 3, r.height * 3])'
SHOT_H=830 node $SHOOT \
  "week=/app/calendar?view=week" \
  "call=$MARIA|$HINT" \
  "calls=/app|$HIDE_LINE" \
  "jobs=/app/jobs?tab=booked|$PILLS" \
  "flow=/app/settings/answering|$STEP3"
SHOT_H=2400 node $SHOOT \
  "week-tall=/app/calendar?view=week" \
  "call-tall=$MARIA" \
  "maria-card=$MARIA|$COMPACT" \
  "transcript=$MARIA|$LATER" \
  "kevin-tall=$KEVIN" \
  "flow-tall=/app/settings/answering|window.scrollTo(0, 0)"
