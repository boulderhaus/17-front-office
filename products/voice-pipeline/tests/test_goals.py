"""Voice v3: goals, the STATE note, the per-call style and the move check."""

from bot.goals import BANK, Goals, bank_question, call_summary, needs_move, pick_style, state_note, style_block
from bot.turns import early_commit_ok, hold_open_s

GOAL = {"goal": {"id": "times", "about": "getting them on the schedule", "why": "so Dale can come out", "expects": "time", "policy": "Two or more open: offer exactly two."}, "open_goals": ["times", "question_1", "recap"], "known": {"name": "Sam"}}


def test_state_note_carries_goal_why_policy_known_and_ledger_never_a_line_to_read():
    g = Goals()
    g.update(GOAL)
    note = state_note(g, ['"gotcha"'], 'the caller opened with "slow drip"', True, 0)
    for part in ("getting them on the schedule", "so Dale can come out", "offer exactly two", "name: Sam", '"gotcha"', "slow drip", "already promised", "plain reaction"):
        assert part in note, part
    assert "Ask the caller next, in these words" not in note


def test_a_hint_from_an_older_server_is_a_topic_and_goals_win():
    g = Goals()
    g.update({"next_question": 'Ask the caller next, in these words: "Do you have pets?"'})
    assert g.hint == "Do you have pets?" and g.next_id == "hint"
    g.update(GOAL)
    assert g.next_id == "times" and g.hint is None
    g.update({"next_question": 'next, ask the caller: "Anything else?"'})
    assert g.next_id == "times"


def test_style_is_one_mood_per_call_and_varies_across_calls():
    assert pick_style(3) == pick_style(3)
    styles = {tuple(sorted(pick_style(seed).items())) for seed in range(20)}
    assert len(styles) >= 6
    block = style_block(pick_style(1))
    assert "style only, never the rules" in block


def test_move_check():
    g = Goals()
    g.update(GOAL)
    assert needs_move(False, False, "Just one small dog.", g, False, "A little dog, okay.")
    assert not needs_move(True, False, "Just one small dog.", g, False, "A little dog, okay.")  # asked something
    assert not needs_move(False, True, "Just one small dog.", g, False, "A little dog, okay.")  # called a tool
    assert not needs_move(False, False, "Do I need to be home?", g, False, "A little dog, okay.")  # answered their question
    assert not needs_move(False, False, "ok", g, True, "A little dog, okay.")  # ending
    done = Goals()
    done.update({"goal": {"id": "goodbye", "about": "x", "why": "y", "expects": "free"}, "open_goals": ["goodbye"]})
    assert not needs_move(False, False, "ok", done, False, "A little dog, okay.")


def test_bank_never_repeats_in_a_call():
    g = Goals()
    g.update({"goal": {"id": "address", "about": "the address", "why": "x", "expects": "address"}, "open_goals": ["address"]})
    used: set[str] = set()
    picks = [bank_question(g, used) for _ in range(len(BANK["address"]))]
    assert len(set(picks)) == len(picks)
    pets = Goals()
    pets.update({"goal": {"id": "question_1", "about": 'the shop\'s own question 1: "Do you have pets?" (in your own words)', "why": "so Dale knows", "expects": "free"}, "open_goals": ["question_1"]})
    assert bank_question(pets, set()).endswith("do you have pets?")


def test_summary_is_one_short_line():
    out = call_summary([("user", "my kitchen faucet has a slow drip " * 10), ("assistant", "oh no"), ("assistant", "name?")])
    assert out.startswith('the caller opened with "my kitchen faucet') and "2 earlier lines" in out
    assert call_summary([]) is None


def test_no_flat_hold_and_silence_commit_only_on_complete_words():
    assert hold_open_s("It's Sam Carter.", "name", 0.0, 0.9) == 0.0
    assert hold_open_s("It's forty two", "address", 0.0, 0.9) == 0.9
    assert early_commit_ok("Hi, my kitchen faucet has a slow drip.", "free")
    assert not early_commit_ok("Hi.", "free")


def test_silence_fallback_waits_longest_for_a_free_statement():
    from bot.turns import silence_commit_for

    assert silence_commit_for("yes_no", 0.45) == 0.45
    assert silence_commit_for("name", 0.45) == silence_commit_for("free", 0.45) == silence_commit_for("address", 0.45) == silence_commit_for(None, 0.45) == 1.0
    assert silence_commit_for("free", 0.0) == 0.0


def test_review_d5_silence_commit_waits_for_the_recognizer_the_voice_detector_and_the_kind_of_answer():
    from bot.turns import silence_commit_ready

    # (a) "My name is John... Smith": a 450 ms (even 900 ms) pause is not the end of a name.
    assert not silence_commit_ready("My name is John", "name", 0.45, 0.45, True, False)
    assert not silence_commit_ready("My name is John", "name", 0.9, 0.45, True, False)
    assert silence_commit_ready("My name is John Smith", "name", 1.05, 0.45, True, False)
    # (b) A soft speaker under our energy floor: the recognizer hasn't guessed an end, or
    # the voice detector still hears them, so no commit however "quiet" our tap says it is.
    assert not silence_commit_ready("I need someone to look at the", "free", 3.0, 0.45, False, False)
    assert not silence_commit_ready("Yes.", "yes_no", 3.0, 0.45, True, True)
    # A connective or a number at the end waits longest.
    assert not silence_commit_ready("It's forty two", "address", 1.2, 0.45, True, False)
    assert silence_commit_ready("It's forty two", "address", 1.45, 0.45, True, False)
    assert silence_commit_ready("Yes.", "yes_no", 0.5, 0.45, True, False)


def test_a_long_statement_gets_a_beat_short_answers_none():
    assert hold_open_s("Hi, um, my kitchen faucet has got this slow drip.", "free", 0.0, 0.9) == 0.55
    assert hold_open_s("The first one works.", "free", 0.0, 0.9) == 0.0
    assert hold_open_s("Yeah.", None, 0.0, 0.9) == 0.0


def test_a_close_counts_as_the_move():
    g = Goals()
    g.update(GOAL)
    assert not needs_move(False, False, "Just one small dog.", g, False, "A little dog, okay. Dale will see you tomorrow at one, have a good one!")


def test_review_f4_an_emptied_reply_always_gets_a_repair():
    """F4: the guard removed the whole answer to the caller's own question: re-prompt, then bank."""
    g = Goals()
    g.update(GOAL)
    assert needs_move(False, False, "How much is it?", g, False, "")
    done = Goals()
    done.update({"goal": {"id": "goodbye", "about": "x", "why": "y", "expects": "free"}, "open_goals": ["goodbye"]})
    assert needs_move(False, False, "ok", done, False, "")
    assert not needs_move(False, True, "ok", g, False, "")  # a tool call is coming


def test_review_d5_a_single_name_and_a_long_answer_get_a_beat():
    assert hold_open_s("My name is John.", "name", 0.0, 0.9) == 0.6
    assert hold_open_s("It's Sam Carter.", "name", 0.0, 0.9) == 0.0
    assert hold_open_s("Hi, um, my kitchen faucet, it's got this slow drip.", "name", 0.0, 0.9) == 0.55
