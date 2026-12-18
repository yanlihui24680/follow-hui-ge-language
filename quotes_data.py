# -*- coding: utf-8 -*-
"""每日励志语库（中英双语）。

用法：sec_module.daily_quote() 按当天日期做种子选一条 —— 同一天全站一致，
跨天自动更换。不是真随机，是「按天随机」：既满足「每天一句」的观感，
又保证同一天不同设备、不同用户看到的是同一句，不会让人觉得系统在乱跳。

条目格式：(英文, 中文)
"""

QUOTES = [
    ("Small steps every day still take you far.",
     "每天走一小步，也能走得很远。"),
    ("Consistency beats intensity in the long run.",
     "长跑里，持续比猛干更管用。"),
    ("You don't have to be perfect to make progress.",
     "不必完美，才有资格进步。"),
    ("Every word you learn is a vote for your future self.",
     "你背下的每一个单词，都是投给未来自己的票。"),
    ("The best time to start was yesterday; the second best is now.",
     "最好的开始时间是昨天，其次是现在。"),
    ("Mistakes are proof that you are trying something new.",
     "犯错说明你正在尝试没做过的事。"),
    ("Twenty minutes today beats two hours next Sunday.",
     "今天二十分钟，胜过下周日两小时。"),
    ("Your streak is a promise you keep to yourself.",
     "连续打卡，是你对自己守过的承诺。"),
    ("Progress is quiet; it rarely announces itself.",
     "进步是安静的，它很少自己吆喝。"),
    ("Review is the real studying; seeing is just the first pass.",
     "真正的学习是复习，看过只是第一遍。"),
    ("Speak the word out loud and it becomes yours.",
     "把单词念出声，它才真正属于你。"),
    ("A word a day keeps the dictionary closed.",
     "每天一个词，词典就再也用不上了。"),
    ("Discipline is choosing what you want most over what you want now.",
     "自律，是把「最想要」排在「现在想要」前面。"),
    ("Hard words are not a wall; they are a door.",
     "难词不是墙，是门。"),
    ("You have already survived 100% of your hardest days so far.",
     "走到今天，你已经熬过了 100% 最难的日子。"),
    ("Listen, then repeat, then use — that is the whole secret.",
     "听、跟读、再用上，秘诀就这三步。"),
    ("The goal is not perfect English, but confident English.",
     "目标不是完美的英语，而是自信的英语。"),
    ("One more page, one more word, one more day.",
     "再读一页，再记一个词，再过一天。"),
    ("Failure in a drill is information, not identity.",
     "练习里的失败是信息，不是身份。"),
    ("Keep the streak alive, even on the tired days.",
     "哪怕状态很差，也别断了连续记录。"),
    ("Clarity comes from repetition, not from inspiration.",
     "清晰来自重复，而不是灵感。"),
    ("A calm mind remembers more than a hurried one.",
     "平静的头脑，比匆忙的头脑记得更牢。"),
    ("Today's new word is tomorrow's old friend.",
     "今天的新词，就是明天的老朋友。"),
    ("Don't count the days; make the days count.",
     "别数过了多少天，让每一天都算数。"),
    ("Score is a number; the sound you built is the real result.",
     "分数是个数字，真正长出来的发音才是收获。"),
    ("Set the bar where you can reach it, then raise it.",
     "把标准放在够得着的地方，然后再抬高。"),
    ("Two minutes of honest practice beats two hours of pretending.",
     "两分钟认真练，胜过两小时装样子。"),
    ("Your future self reads everything you write today.",
     "未来的你会读到你今天写下的一切。"),
    ("Curiosity is the cheapest and strongest fuel.",
     "好奇心是最便宜也最有力的燃料。"),
    ("Repeat until it is boring, then keep going a little more.",
     "重复到无聊，然后再多坚持一点点。"),
    ("Every expert was once a beginner who kept showing up.",
     "每个高手都曾是那个不断出现的初学者。"),
    ("Measure the days you learned, not only the days you logged in.",
     "记住真正学习的那些天，而不只是登录过的那些天。"),
    ("Be curious about the word you almost skipped.",
     "对那个差点跳过的单词多一点好奇。"),
    ("Consistency is a quiet kind of courage.",
     "坚持是一种安静的勇气。"),
    ("Your streak is proof that small things can still be big.",
     "你的连续记录证明：小事也能积成大事。"),
    ("Say it out loud today, use it tomorrow.",
     "今天念出声，明天用得上。"),
]


def pick(day_seed=None, n=None):
    """按种子取一条；(day_seed, n) 相同则结果相同。"""
    import hashlib
    size = n or len(QUOTES)
    h = hashlib.md5(str(day_seed).encode("utf-8")).hexdigest()
    return QUOTES[int(h, 16) % size]
