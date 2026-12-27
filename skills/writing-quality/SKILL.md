---
name: writing-quality
description: Write prose humans read (PR descriptions, commit bodies, escalation questions, review comments and replies, issue comments, docs) in plain, specific English without AI tells. Use when drafting or editing any text a person will read, especially before gh pr create, an escalation question, or a review reply.
---

# Writing quality

People read what agents write: PR descriptions, escalation questions, review replies and
issue comments. Readers skim, and they stop trusting text that sounds generated. Write
like a careful engineer writing to a busy colleague.

## Rules

1. **Lead with the point.** First sentence: what changed, what you need, or what is wrong.
   Background comes after it, if at all.
2. **Be specific.** Name the file, function, test, command, number or URL. Replace
   "improves robustness" with what now happens that did not before.
3. **Say it once.** No summary of what you are about to say, and no recap of what you said.
4. **Plain words, short sentences.** One idea per sentence. Active voice: "the poller
   retries the call", not "the call is retried".
5. **No hype or hedging.** State facts at the confidence you have them. If you are unsure,
   say what you checked and what you did not.
6. **Prefer prose to bullet lists for reasoning.** Lists suit steps, options and
   inventories. A chain of "because" belongs in sentences.
7. **Format lightly.** Headings only in long documents. Bold only for the one thing a
   reader must not miss. No emoji except the repo's own markers.
8. **Full links.** Write the full URL for every PR, issue, commit or CI run.

## AI tells to avoid

Delete these or replace them with something concrete.

| Avoid | Why |
|---|---|
| "delve", "dive into", "explore" | filler verbs |
| "leverage", "utilize", "harness" | say "use" |
| "robust", "seamless", "comprehensive", "cutting-edge", "powerful" | unmeasured praise |
| "It's worth noting that", "It's important to note" | just state the thing |
| "In today's …", "In the realm of", "landscape", "tapestry" | throat-clearing |
| "This PR aims to", "This change serves to" | say what it does |
| "Great question!", "Certainly!", "I hope this helps" | chat filler |
| "not only X but also Y", "it's not just X, it's Y" | stock rhetorical frame |
| "ensure", "facilitate", "streamline", "enhance" | vague; name the effect |
| "a testament to", "plays a crucial role", "pivotal" | inflated importance |
| "Furthermore", "Moreover", "Additionally" at sentence start | usually deletable |
| groups of three adjectives ("fast, reliable, and scalable") | padding pattern |
| em-dash chains and colon-led reveals in every sentence | rhythm tell |
| "In summary", "In conclusion", "Overall" | recap of text just read |

## Plain-English alternatives

| Instead of | Write |
|---|---|
| utilize / leverage | use |
| in order to | to |
| prior to / subsequent to | before / after |
| at this point in time | now |
| due to the fact that | because |
| a number of | some, or the number |
| is able to | can |
| in the event that | if |
| with regard to | about |
| facilitate | help, allow, or the actual verb |
| implement a fix for | fix |
| perform validation of | validate |
| make a decision | decide |
| functionality | feature, or what it does |

## Surface recipes

**PR description.** First line: what the PR changes and why, in one or two sentences.
Then what a reviewer needs: the approach if it is not obvious, what you tested and how,
and anything deliberately left out (with its follow-up issue URL). End with the issue
link (`Closes #N` only if you delivered all of it).

**Escalation question.** One question a human can answer in a line. Give the decision,
the options you see, your recommendation and what each option costs. Do not narrate
what you tried before the question; put that after it, briefly.

> Should `pollOnce` skip archived repos or report them as blocked? Skipping is a
> one-line filter; reporting needs a new status. I recommend skipping.

**Review reply.** Say what you changed and where ("Fixed in abc123: the guard now
checks `null` too"), or why you did not change it. Do not thank the reviewer or restate
the comment.

**Commit body.** Why the change was needed and anything surprising. The diff shows what.

## Final check

Before posting, reread the text once and ask: would a colleague write this sentence?
Cut every sentence that a reader could skip without losing information.
