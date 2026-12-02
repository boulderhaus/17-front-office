from bot.style import (
    HARD_WORD_CAP,
    TurnShaper,
    clean_text,
    drop_leading_ack,
    is_backchannel,
    is_safety_line,
    is_yes_no,
    say_house_number,
    say_number,
    shape_reply,
    speak_numbers,
    strip_banned,
    strip_markdown,
    truncate_words,
    word_count,
)


def stream(shaper: TurnShaper, text: str, step: int = 3) -> list[str]:
    out = []
    for i in range(0, len(text), step):
        out += shaper.feed(text[i : i + step])
    out += shaper.finish()
    return out


# --- markdown and banned phrases -------------------------------------------


def test_strips_markdown_and_lists():
    assert strip_markdown("**Sure** thing, see [here](http://x)") == "Sure thing, see here"
    assert "1." not in strip_markdown("1. Leak\n2. Clog")
    assert "-" not in strip_markdown("- one\n- two")


def test_banned_phrases_removed_and_sentence_recapitalised():
    assert strip_banned("Absolutely, I can get someone out.") == "I can get someone out."
    assert strip_banned("Of course! What's the address?") == "What's the address?"
    assert strip_banned("I'd be happy to help. What's going on?") == "What's going on?"
    assert strip_banned("I can certainly do that.") == "I can do that."


def test_banned_whole_sentences():
    out = strip_banned("I understand how frustrating that must be. Is water still running?")
    assert out == "Is water still running?"
    assert strip_banned("Great question! We do drains.") == "We do drains."


def test_ordinal_list_openers_removed():
    assert strip_banned("First, turn the valve off.") == "Turn the valve off."


def test_no_banned_words_survive():
    text = "Certainly! Absolutely. Of course, I'd be happy to help you with that."
    out = clean_text(text).lower()
    for banned in ("certainly", "absolutely", "of course", "happy to"):
        assert banned not in out


# --- numbers -----------------------------------------------------------------


def test_say_number():
    assert say_number(7) == "seven"
    assert say_number(45) == "forty-five"
    assert say_number(125) == "a hundred twenty-five"
    assert say_number(1500) == "a thousand five hundred"


def test_house_numbers_in_pairs():
    assert say_house_number(1234) == "twelve thirty-four"
    assert say_house_number(905) == "nine oh five"
    assert say_house_number(1900) == "nineteen hundred"
    assert say_house_number(2005) == "twenty oh five"


def test_times():
    assert speak_numbers("at 2:30 PM") == "at two thirty p.m."
    assert speak_numbers("by 10:05 am") == "by ten oh five a.m."
    assert speak_numbers("around 3pm") == "around three p.m."
    assert speak_numbers("at 9:00") == "at nine"


def test_money_phone_date_ordinal_percent():
    assert speak_numbers("$150") == "a hundred fifty dollars"
    assert speak_numbers("$1") == "one dollar"
    assert speak_numbers("555-010-0199") == "five five five, zero one zero, zero one nine nine"
    assert speak_numbers("on 12/3") == "on December third"
    assert speak_numbers("the 21st") == "the twenty-first"
    assert speak_numbers("10% off") == "ten percent off"


def test_address():
    assert speak_numbers("1234 Maple St") == "twelve thirty-four Maple Street"


def test_plain_counts():
    assert speak_numbers("2 techs") == "two techs"


# --- caller-line classifiers --------------------------------------------------


def test_backchannel_and_yes_no():
    assert is_backchannel("mhm")
    assert is_backchannel("Yeah, okay.")
    assert not is_backchannel("wait, that's wrong")
    assert not is_backchannel("")
    assert is_yes_no("Yes.")
    assert is_yes_no("nope")
    assert not is_yes_no("my water heater is leaking")


def test_safety_line():
    assert is_safety_line("If you smell gas, leave the house and call 911.")
    assert not is_safety_line("What's the address?")


def test_drop_leading_ack():
    assert drop_leading_ack("Okay, so what's the address?") == "So what's the address?"
    assert drop_leading_ack("Okay.") == "Okay."


# --- length -------------------------------------------------------------------


def test_truncate_prefers_comma():
    text = "We can send someone tomorrow morning, and they will check the heater and the pipes and the drain too"
    out = truncate_words(text, 12)
    assert out == "We can send someone tomorrow morning."


def test_short_reply_unchanged():
    assert shape_reply("Got it. What's the address there?") == "Got it. What's the address there?"


def test_breath_budget_drops_the_middle_but_keeps_the_question():
    long = (
        "Okay so the water heater in the garage has been making that banging noise since Monday night. "
        "That usually means sediment has built up in the tank over the years and it needs a flush. "
        "Dale sees a lot of those this time of year with the cold weather coming in. Anything else I should know?"
    )
    out = shape_reply(long)
    assert out.endswith("Anything else I should know?")
    assert "Dale sees" not in out
    assert word_count(out) <= HARD_WORD_CAP + 6


def test_a_recap_fits_in_one_breath():
    # Voice v3: a recap of ~30 words is one turn, never chopped into pieces.
    recap = "Okay Sam, so that's the slow drip at the kitchen faucet, over on Birch Lane, tomorrow at eight, and Dale knows about the little dog."
    assert shape_reply(recap) == recap

def test_hard_cap_on_run_on():
    run_on = " ".join(["word"] * 40)
    out = shape_reply(run_on)
    assert word_count(out) <= HARD_WORD_CAP


def test_sentence_max():
    out = shape_reply("It drips. It's old. It squeaks. It leaks. It rattles. It hums. It buzzes.")
    assert out == "It drips. It's old. It squeaks. It leaks. It rattles."


def test_emergency_exempt_from_cap():
    line = (
        "If you smell gas, leave the house right now with everyone, don't flip any switches, "
        "don't use the phone inside, don't light anything, and call 911 or the gas company from outside "
        "once you're safe, then wait for them out front by the street."
    )
    out = shape_reply(line, exempt=True)
    assert word_count(out) > HARD_WORD_CAP


def test_safety_content_exempt_even_without_flag():
    line = (
        "Please leave the house now and call 911 from outside, and keep everyone away from the "
        "basement until the fire department says it's safe, and don't go back in for anything, "
        "not even the pets' things or your keys or your wallet or your phone charger, until they say so."
    )
    assert word_count(shape_reply(line)) > HARD_WORD_CAP


def test_question_kept_even_after_a_question_turn():
    # Dropping it left the caller in silence on a real call: the question stays.
    shaper = TurnShaper()
    shaper.start_turn()
    stream(shaper, "Sorry about that. What's the address?")
    shaper.start_turn()
    second = stream(shaper, "Got it, Maple Street. Is that a house?")
    assert second[-1].endswith("Is that a house?")  # v8: the short line rides with it

def test_question_kept_when_it_is_the_whole_reply():
    shaper = TurnShaper(prev_turn_ended_with_question=True)
    shaper.start_turn()
    assert " ".join(stream(shaper, "And the best number for you?")) == "And the best number for you?"


def test_held_question_released_when_more_follows():
    shaper = TurnShaper(prev_turn_ended_with_question=True)
    shaper.start_turn()
    out = stream(shaper, "Got it. Is it leaking now? Okay.")
    # Voice v6: "Got it." rides with the question as one piece.
    assert any("Is it leaking now?" in piece for piece in out)


def test_streaming_releases_first_clause_before_reply_ends():
    shaper = TurnShaper()
    shaper.start_turn()
    early = shaper.feed("Okay, the tech can come out tomorrow, ")
    assert early and early[0].startswith("Okay")
    assert "tomorrow" in " ".join(early)


def test_streaming_does_not_split_on_abbreviations():
    shaper = TurnShaper()
    shaper.start_turn()
    out = stream(shaper, "We'll be there at 2 p.m. tomorrow.", step=2)
    assert out == ["We'll be there at two p.m. tomorrow."]


def test_ack_played_strips_reply_opener():
    out = shape_reply("Okay, what's the address?", ack_played=True)
    assert out == "What's the address?"


def test_interrupt_stops_turn():
    shaper = TurnShaper()
    shaper.start_turn()
    shaper.feed("We can come out at nine. ")
    shaper.interrupt()
    assert shaper.feed("And another thing. ") == []
    assert shaper.spoken == "We can come out at nine."


# --- amendments A2 / A5 -------------------------------------------------------

from bot.style import caller_reports_danger, clean_text_counted, is_disclosure, trim_commas  # noqa: E402


def test_tool_result_turn_has_the_same_breath():
    reply = (
        "I've got tomorrow between eight and ten in the morning. "
        "There's also one to three in the afternoon. Both are with Mike."
    )
    assert shape_reply(reply) == shape_reply(reply, long_ok=True) == reply

def test_disclosure_exempt_from_cap():
    line = (
        "I'm a virtual assistant for the shop, so I can take down the details and get the owner "
        "to call you back about the leak this afternoon, and I'll make sure the owner has everything "
        "you told me, including the gate code and the dog and the side door around the back."
    )
    assert is_disclosure(line)
    assert word_count(shape_reply(line)) > HARD_WORD_CAP


def test_rule_counts_recorded_without_text():
    shaper = TurnShaper()
    shaper.start_turn()
    stream(shaper, "**Absolutely**, we're open weekdays from eight. Two here. Three here. Four. Five. Six dropped. Seven too.")
    assert shaper.rules.get("markdown") == 1
    assert shaper.rules.get("banned_phrase") == 1
    assert shaper.rules.get("extra_sentence_dropped") == 2
    shaper.start_turn()
    stream(shaper, "We have 3 trucks.")
    assert shaper.rules.get("spoken_numbers") == 1
    assert all(isinstance(k, str) and isinstance(v, int) for k, v in shaper.rules.items())


def test_shaper_done_once_the_question_is_asked():
    shaper = TurnShaper()
    shaper.start_turn()
    shaper.feed("We can get a plumber out to look at it soon. And Dale will call first. ")
    assert not shaper.done  # past the cap, still listening for a question
    shaper.feed("Which time works? ")
    assert shaper.done and shaper.asked
    assert shaper.feed("More words. ") == []
    assert shaper.rules.get("dropped_after_question") == 1

def test_caller_danger_backstop():
    assert caller_reports_danger("I smell gas in the basement")
    assert caller_reports_danger("there's smoke coming from the heater")
    assert caller_reports_danger("the CO alarm keeps going off")
    assert not caller_reports_danger("my sink is leaking")


def test_comma_trim():
    assert trim_commas("We checked it, and it's fine.") == "We checked it and it's fine."
    assert clean_text_counted("We checked it, and it's fine.", comma_trim=True)[1] == ["comma_trim"]
    assert clean_text_counted("We checked it, and it's fine.")[1] == []


def test_backchannel_spelling_variants():
    for text in ("Mhmm.", "mmhmm", "Uh-huh.", "hmmm", "Mm-hmm, yeah."):
        assert is_backchannel(text), text


def test_number_at_sentence_end():
    assert speak_numbers("Or one to 3.") == "Or one to three."
    assert speak_numbers("It's 2.5 inches") == "It's 2.5 inches"


# --- real-call defects, Dec 2 ---------------------------------------------------

NEXT = 'next, ask the caller: "What kind of pet do you have?"'


def test_server_question_is_never_appended_a_no_move_reply_is_reported():
    # Voice v3: the server's words are never glued on; the session asks the model again.
    shaper = TurnShaper()
    shaper.start_turn(pending_question="What kind of pet do you have?")
    out = stream(shaper, "Nice to meet you, Sam.")
    assert " ".join(out) == "Nice to meet you, Sam." and not shaper.made_move
    shaper.start_turn()
    stream(shaper, "Nice to meet you, Sam. What's the address?")
    assert shaper.made_move and shaper.asked
    shaper.start_turn(closing=True)
    stream(shaper, "Thanks Sam, bye now.")
    assert shaper.made_move


def test_no_question_appended_when_the_reply_asked_one():
    out = shape_reply("Nice to meet you, Sam. What's the address?", pending_question="What kind of pet do you have?")
    assert out == "Nice to meet you, Sam. What's the address?"


def test_facts_guard_blocks_what_no_tool_returned():
    from bot.style import FactBook

    facts = FactBook()
    shaper = TurnShaper(facts=facts)
    shaper.start_turn()
    out = stream(shaper, "The service call is $89. We do cover Lakeview. I can get someone out tomorrow at 9 in the morning. What's the address?")
    assert " ".join(out) == "What's the address?"
    assert shaper.rules.get("fact_price") == 1 and shaper.rules.get("fact_coverage") == 1 and shaper.rules.get("fact_time") == 1
    facts.add_tool("check_service_area", {"status": "covered"})
    facts.add_tool("check_availability", {"status": "ok", "say": "Okay, I've got tomorrow at 8 AM or 1 PM."})
    shaper.start_turn()
    out = stream(shaper, "We do cover Lakeview. So eight or one, which is better?")
    assert " ".join(out).startswith("We do cover Lakeview.") and shaper.rules.get("fact_time") is None
    # The caller's own day and time come back fine.
    facts.add_caller("Thursday around 10 would be great.")
    shaper.start_turn()
    assert stream(shaper, "Thursday around ten, perfect. Anything else?")


def test_phrase_ledger_drops_a_repeated_opening_acknowledgement():
    from bot.style import PhraseLedger

    ledger = PhraseLedger()
    shaper = TurnShaper(ledger=ledger)
    shaper.start_turn()
    assert " ".join(stream(shaper, "Gotcha, a slow drip. What's your name?")) == "Gotcha, a slow drip. What's your name?"
    shaper.start_turn()
    assert " ".join(stream(shaper, "Gotcha, Sam. What's the best number?")) == "Sam. What's the best number?"
    assert shaper.rules.get("ack_repeat_dropped") == 1
    assert '"gotcha"' in ledger.already_said()
    assert any(o.startswith('"a slow drip') for o in ledger.already_said())


def test_garbage_from_the_model_is_never_spoken():
    out = shape_reply("7173151800000000000000000000000000. Where's the house?")
    assert out == "Where's the house?"


def test_content_overlap():
    from bot.style import shares_content

    assert shares_content("Oh, a slow drip, okay.", "my kitchen faucet has a slow drip")
    assert not shares_content("Got it.", "my kitchen faucet has a slow drip")


def test_hint_without_a_question_is_not_read_out():
    from bot.style import question_from_hint

    assert question_from_hint("Confirm the window and say goodbye.") is None
    assert question_from_hint('next, ask the caller: "Is the water off?"') == "Is the water off?"


def test_goodbye_is_completed_and_never_capped():
    out = shape_reply("Thanks for calling.", closing=True)
    assert out == "Thanks for calling. The owner gets your details now and will call you to set it up. Bye now."
    full = "Thanks so much for calling, Sam. The owner will call you back soon about the leak under the sink. Bye now."
    assert shape_reply(full, closing=True) == full
    assert shape_reply("Okay, thanks.", closing=True, pending_question="What's your address?").endswith("Bye now.")


def test_goodbye_is_one_utterance_and_the_callback_is_said_once():
    shaper = TurnShaper()
    shaper.start_turn(closing=True)
    out = stream(shaper, "Thanks so much, Sam.")
    # The completion (callback + bye) is one piece, not a separate "Bye." after a pause.
    assert out[-1] == "The owner gets your details now and will call you to set it up. Bye now."
    assert " ".join(out[:-1]) == "Thanks so much, Sam."
    shaper.start_turn(closing=True)
    out = stream(shaper, "Dale will call you back to set it up. Thanks, bye!")
    assert "call you" not in " ".join(out) and out[-1].endswith("bye!")
    assert shaper.rules.get("callback_repeat_dropped") == 1


def test_tool_only_closing_response_adds_nothing():
    shaper = TurnShaper()
    shaper.start_turn(closing=True)
    assert shaper.finish() == []


def test_goodbye_bye_goes_last_and_asks_nothing():
    out = shape_reply("You're all set. Thanks for calling, bye now. Anything else?", closing=True)
    assert out == "You're all set. The owner gets your details now and will call you to set it up. Thanks for calling, bye now."


def test_no_question_appended_before_a_tool_call():
    shaper = TurnShaper()
    shaper.start_turn(pending_question="Is the water shut off?")
    out = shaper.feed("One sec, let me check the schedule. ")
    out += shaper.finish(continues=True)
    assert out == ["One sec, let me check the schedule."]


def test_no_one_sec_after_the_result_is_in():
    out = shape_reply("One sec while I check openings. Which window works for you?", long_ok=True)
    assert out == "Which window works for you?"
    assert shape_reply("One sec, let me check.") == "One sec, let me check."


def test_a_second_pass_never_starts_over_with_the_same_words():
    from bot.style import PhraseLedger

    ledger = PhraseLedger()
    shaper = TurnShaper(ledger=ledger)
    shaper.start_turn()
    stream(shaper, "Sam Carter, got it.")
    shaper.start_turn()
    out = stream(shaper, "Sam Carter, got it. And is this number the best one?")
    assert " ".join(out) == "And is this number the best one?" and shaper.rules.get("repeat_dropped") == 1


def test_the_state_note_is_never_read_out():
    out = shape_reply('STATE (for you only; never read out): Known: problem="drip" Open: name. What\'s your name?')
    assert out == "" or "STATE" not in out
    assert "Known:" not in shape_reply("Known: name Sam. Goal: address.")


def test_no_dispatch_claims_and_an_emergency_goodbye():
    from bot.style import FactBook

    shaper = TurnShaper(facts=FactBook(), owner="Dale")
    shaper.start_turn()
    assert stream(shaper, "Dale's on his way. Stay outside, okay?") == ["Stay outside, okay?"]
    shaper.emergency = True
    shaper.start_turn(closing=True)
    out = " ".join(stream(shaper, "Stay safe."))
    assert "Dale has been alerted and will call you right back." in out and "set it up" not in out


def test_review_s1_the_get_out_line_is_never_deduplicated():
    """S1: the backstop said it; the server's escalation repeats it; the repeat is still spoken."""
    from bot.style import FactBook, PhraseLedger

    ledger = PhraseLedger()
    shaper = TurnShaper(ledger=ledger, facts=FactBook())
    shaper.start_turn(exempt=True)
    line = "Please leave the house now and call 911 from outside."
    first = stream(shaper, line)
    shaper.start_turn(exempt=True)
    assert stream(shaper, line) == first
    # An ack the ledger already holds is not stripped off it either.
    shaper.start_turn()
    stream(shaper, "Okay, what's the address?")
    shaper.start_turn()
    assert " ".join(stream(shaper, "Okay, leave the house now and call 911 from outside.")).startswith("Okay")


def test_review_s3_only_the_safety_sentence_is_exempt_from_the_facts_guard():
    from bot.style import FactBook

    shaper = TurnShaper(facts=FactBook())
    shaper.start_turn()
    out = " ".join(stream(shaper, "There is a gas leak, so leave the house now and call 911 from outside. Dale is on his way. The visit costs $900."))
    assert "911" in out.replace("nine one one", "911") and "on his way" not in out and "dollars" not in out


def test_review_f1_a_returned_time_does_not_authorise_other_minutes_halves_or_days():
    from bot.style import FactBook

    f = FactBook()
    f.add_tool("check_availability", {"status": "ok", "say": "Okay, I've got tomorrow at 8 AM or 1 PM."})
    assert f.violation("So eight a.m. tomorrow, perfect.") is None
    assert f.violation("How about 8:45 PM tomorrow?") == "fact_time"
    assert f.violation("How about eight in the evening?") == "fact_time"
    assert f.violation("Eight a.m. on Thursday works.") == "fact_day"


def test_review_f2_spelled_out_amounts_are_checked():
    from bot.style import FactBook

    f = FactBook()
    f.add_tool("get_approved_answer", {"status": "approved", "answer": "The service call is $89."})
    assert f.violation("That's two hundred dollars.") == "fact_price"
    assert f.violation("It's eighty-nine dollars to come out.") is None
    assert f.violation("The service call is $89.") is None


def test_review_f3_an_address_is_never_read_as_a_time():
    from bot.style import FactBook

    f = FactBook()
    f.add_caller("It's 12 Elm Place in Lakeview. Or the rental at 45 Oak Circle, 7 Harbor Boulevard, 9 Pine Terrace.")
    for line in ("Okay, 12 Elm Place, got it.", "So that's at 45 Oak Circle?", "At 7 Harbor Boulevard, right?", "at 9 Pine Terrace"):
        assert f.violation(line) is None, line
    assert f.violation("At 3 we can come out.") == "fact_time"


def test_review_w1_no_preference_for_a_time_after_an_offer():
    shaper = TurnShaper()
    shaper.start_turn()
    out = stream(shaper, "Eight a.m. works best for me, if that's good for you. Which one's better for you?")
    assert " ".join(out) == "Which one's better for you?" and shaper.rules.get("self_preference_dropped") == 1


def test_review_w2_the_opening_interjection_is_a_frame():
    from bot.style import PhraseLedger

    ledger = PhraseLedger()
    shaper = TurnShaper(ledger=ledger)
    for reply, expect in (
        ("Oh, a slow drip, those drive you nuts. What's your name?", "Oh, a slow drip"),
        ("Oh yeah, tomorrow at eight works great for the visit. Any pets?", "Tomorrow at eight"),
        ("Oh, perfect, we're all set then. Anything else?", "We're all set"),
    ):
        shaper.start_turn()
        assert " ".join(stream(shaper, reply)).startswith(expect), reply


def test_other_scripts_from_the_model_are_never_spoken():
    assert shape_reply("Y政府采购, which one of those works for you?") == ""
    assert shape_reply("Which one works — the eight or the one?") != ""


def test_never_an_address_the_caller_did_not_give():
    from bot.style import FactBook

    f = FactBook()
    f.add_caller("It's forty two Birch Lane in Lakeview.")
    assert f.violation("It's fourteen twenty-two Lakeview Avenue.") == "fact_address"
    assert f.violation("Forty-two Birch Lane, got it.") is None
    assert f.violation("So that's 42 Birch Ln?") is None
