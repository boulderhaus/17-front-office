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


def test_cap_drops_the_middle_but_keeps_the_question():
    long = (
        "We can get a plumber out to you tomorrow morning between eight and ten. "
        "They will look at the heater and the valve. Anything else I should know?"
    )
    out = shape_reply(long)
    assert out.endswith("Anything else I should know?")
    assert "They will look" not in out

def test_hard_cap_on_run_on():
    run_on = " ".join(["word"] * 40)
    out = shape_reply(run_on)
    assert word_count(out) <= HARD_WORD_CAP


def test_two_sentence_max():
    out = shape_reply("Okay. Got it. Thanks. Sure.")
    assert out == "Okay. Got it."


def test_emergency_exempt_from_cap():
    line = (
        "If you smell gas, leave the house right now with everyone, don't flip any switches, "
        "and call 911 from outside once you're safe."
    )
    out = shape_reply(line, exempt=True)
    assert word_count(out) > HARD_WORD_CAP


def test_safety_content_exempt_even_without_flag():
    line = (
        "Please leave the house now and call 911 from outside, and keep everyone away from the "
        "basement until the fire department says it's safe."
    )
    assert word_count(shape_reply(line)) > HARD_WORD_CAP


def test_question_kept_even_after_a_question_turn():
    # Dropping it left the caller in silence on a real call: the question stays.
    shaper = TurnShaper()
    shaper.start_turn()
    stream(shaper, "Sorry about that. What's the address?")
    shaper.start_turn()
    second = stream(shaper, "Got it, Maple Street. Is that a house?")
    assert second[-1] == "Is that a house?"

def test_question_kept_when_it_is_the_whole_reply():
    shaper = TurnShaper(prev_turn_ended_with_question=True)
    shaper.start_turn()
    assert stream(shaper, "And the best number for you?") == ["And the best number for you?"]


def test_held_question_released_when_more_follows():
    shaper = TurnShaper(prev_turn_ended_with_question=True)
    shaper.start_turn()
    out = stream(shaper, "Got it. Is it leaking now? Okay.")
    assert "Is it leaking now?" in out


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


def test_tool_result_turn_gets_soft_cap():
    reply = (
        "I've got tomorrow between eight and ten in the morning. "
        "There's also one to three in the afternoon. Both are with Mike."
    )
    short = shape_reply(reply)
    long = shape_reply(reply, long_ok=True)
    assert word_count(short) <= HARD_WORD_CAP
    assert word_count(long) > word_count(short)
    assert word_count(long) <= 34

def test_disclosure_exempt_from_cap():
    line = (
        "I'm a virtual assistant for the shop, so I can take down the details and get the owner "
        "to call you back about the leak this afternoon."
    )
    assert is_disclosure(line)
    assert word_count(shape_reply(line)) > HARD_WORD_CAP


def test_rule_counts_recorded_without_text():
    shaper = TurnShaper()
    shaper.start_turn()
    stream(shaper, "**Absolutely**, we're open at 9:00 AM. Second sentence here. Third one dropped. Fourth.")
    assert shaper.rules.get("markdown") == 1
    assert shaper.rules.get("banned_phrase") == 1
    assert shaper.rules.get("spoken_numbers") == 1
    assert shaper.rules.get("extra_sentence_dropped") == 2
    assert all(isinstance(k, str) and isinstance(v, int) for k, v in shaper.rules.items())


def test_shaper_done_once_the_question_is_asked():
    shaper = TurnShaper()
    shaper.start_turn()
    shaper.feed("We can get a plumber out tomorrow morning between eight and ten. And they will call first. ")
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


def test_ack_only_reply_gets_the_pending_question():
    from bot.style import question_from_hint

    q = question_from_hint(NEXT)
    out = shape_reply("Nice to meet you, Sam.", pending_question=q)
    assert out == "Nice to meet you, Sam. What kind of pet do you have?"
    out = shape_reply("Got it. Small dog.", pending_question=question_from_hint('next, ask the caller: "Is the dog friendly?"'))
    assert out == "Got it. Small dog. Is the dog friendly?"


def test_extra_sentence_dropped_never_takes_the_question():
    reply = "Got it. Small dog. That's helpful for the tech to know. Is it okay around strangers?"
    out = shape_reply(reply, pending_question="Is the dog friendly?")
    assert out.endswith("Is it okay around strangers?")
    assert "helpful" not in out
    assert out.startswith("Got it.")


def test_no_question_appended_when_the_reply_asked_one():
    out = shape_reply("Nice to meet you, Sam. What's the address?", pending_question="What kind of pet do you have?")
    assert out == "Nice to meet you, Sam. What's the address?"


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


def test_tool_only_closing_response_adds_nothing():
    shaper = TurnShaper()
    shaper.start_turn(closing=True)
    assert shaper.finish() == []


def test_goodbye_bye_goes_last_and_asks_nothing():
    out = shape_reply("You're set for tomorrow. Thanks for calling, bye now. Anything else?", closing=True)
    assert out == "You're set for tomorrow. The owner gets your details now and will call you to set it up. Thanks for calling, bye now."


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
