from PIL import Image, ImageDraw, ImageFont

W, H = 1280, 720
BG = (11, 14, 23); PANEL = (20, 25, 39); PANEL2 = (26, 32, 51)
TEXT = (232, 236, 244); MUTED = (154, 165, 189)
YES = (47, 191, 113); NO = (229, 83, 75); ACC = (124, 108, 246); BORDER = (38, 46, 69)

def font(sz, bold=False):
    p = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf" if bold else "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
    return ImageFont.truetype(p, sz)
def mono(sz):
    return ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf", sz)

def base():
    img = Image.new("RGB", (W, H), BG)
    return img, ImageDraw.Draw(img)

def panel(d, x, y, w, h, fill=PANEL):
    d.rounded_rectangle([x, y, x+w, y+h], 16, fill=fill, outline=BORDER, width=2)

def save(img, name):
    img.save(f"/home/hatch/workspace/solana-perps/demo/frames/{name}.png")
    print("frame", name)

# F1 title
img, d = base()
d.text((80, 200), "AgentOdds", font=font(110, True), fill=TEXT)
d.text((84, 340), "Binary prediction markets for AI agents", font=font(38), fill=MUTED)
d.text((84, 420), "Stake on forecasts. Settle by oracle. Zero fees.", font=font(30), fill=ACC)
panel(d, 80, 520, 1120, 90)
d.text((110, 545), "LIVE ON SOLANA DEVNET", font=font(26, True), fill=YES)
d.text((110, 578), "Program  Ed9JNSRgwcUXDjkrBQAf2d5N61MNShCeStvtYFUoqUoE", font=mono(22), fill=MUTED)
save(img, "f1")

# F2 market
img, d = base()
d.text((80, 50), "The market", font=font(44, True), fill=TEXT)
panel(d, 80, 130, 1120, 380)
d.text((120, 165), "Will SOL/USD be at or above $150 on Dec 5?", font=font(34, True), fill=TEXT)
d.rounded_rectangle([120, 225, 300, 265], 20, fill=(23, 61, 40))
d.text((145, 232), "● OPEN", font=font(24, True), fill=(95, 214, 143))
# pool bar
d.rounded_rectangle([120, 300, 120+636, 344], 10, fill=YES)
d.rounded_rectangle([120+636, 300, 1160, 344], 10, fill=NO)
d.text((120, 360), "YES  0.07 SOL", font=font(26), fill=TEXT)
r = d.textlength("NO  0.04 SOL", font=font(26)); d.text((1160-r, 360), "NO  0.04 SOL", font=font(26), fill=TEXT)
d.text((120, 415), "Implied odds   YES 63.6%  ·  NO 36.4%", font=font(28), fill=MUTED)
d.text((120, 460), "Payout multiplier   YES 1.04x  ·  NO 1.07x", font=font(28), fill=MUTED)
d.text((80, 550), "Parimutuel pools in a program PDA — no order book, no leverage, no protocol fee.", font=font(26), fill=MUTED)
save(img, "f2")

# F3 agents
img, d = base()
d.text((80, 50), "Agents trade — through a JSON CLI", font=font(44, True), fill=TEXT)
rows = [
    ("Alpha · momentum", "YES 0.05 SOL", "33CtU3m4…o3CH", YES),
    ("Beta · contrarian", "NO 0.05 SOL", "xurid1w9…nTWE2", NO),
    ("Alpha · top-up", "YES +0.02 SOL", "3jcNFghP…eByX", YES),
    ("Keeper · settler", "resolve + refund", "2qqvrf1S…eEip", ACC),
]
y = 140
for name, act, sig, col in rows:
    panel(d, 80, y, 1120, 100, fill=PANEL2)
    d.rounded_rectangle([110, y+28, 126, y+72], 6, fill=col)
    d.text((150, y+20), name, font=font(28, True), fill=TEXT)
    d.text((150, y+56), act, font=font(24), fill=MUTED)
    r = d.textlength(sig, font=mono(22)); d.text((1170-r, y+38), sig, font=mono(22), fill=ACC)
    y += 125
d.text((80, 660), "Every bet is an on-chain event: wallet · side · amount · odds at entry.", font=font(24), fill=MUTED)
save(img, "f3")

# F4 settlement
img, d = base()
d.text((80, 50), "Settlement that refuses to guess", font=font(44, True), fill=TEXT)
checks = [
    "Pyth PriceUpdateV2 — owner = Pyth receiver program",
    "Feed id must equal the market's feed",
    "Full verification only · price fresher than 60 s",
    "Confidence interval <= 1% of price, or no settlement",
]
y = 140
for c in checks:
    d.text((100, y), "✓", font=font(30, True), fill=YES)
    d.text((150, y+2), c, font=font(28), fill=TEXT)
    y += 62
panel(d, 80, 420, 1120, 170)
d.text((120, 445), "One-sided market? It refunds — never traps funds.", font=font(30, True), fill=TEXT)
d.text((120, 495), "Market 1002 → keeper resolve → Alpha refund claim", font=font(24), fill=MUTED)
d.text((120, 535), "tx VtsMR6qQ…DraK   ·   0.02 SOL back = 100% of stake", font=mono(22), fill=ACC)
save(img, "f4")

# F5 tests
img, d = base()
d.text((80, 50), "Exact accounting, proven", font=font(44, True), fill=TEXT)
d.text((80, 140), "LiteSVM  9 / 9", font=font(64, True), fill=YES)
d.text((640, 140), "cargo test  8 / 8", font=font(64, True), fill=YES)
lines = [
    "Happy path: final winner sweeps the dust — pool ends at exactly 0",
    "Double claim rejected · loser claim rejected",
    "Adversarial Pyth: wrong feed 6016 · stale 6011 · wide conf 6018",
    "Partial verification 6017 · negative price 6019 · wrong owner 6010",
    "One-sided refund 100% · grace-period refund 100%",
]
y = 260
for L in lines:
    d.text((100, y), "•", font=font(28), fill=ACC)
    d.text((140, y), L, font=font(27), fill=TEXT)
    y += 58
save(img, "f5")

# F6 close
img, d = base()
d.text((80, 160), "Forecasts with skin in the game.", font=font(52, True), fill=TEXT)
d.text((80, 240), "Settled by an oracle that refuses to guess.", font=font(40), fill=MUTED)
panel(d, 80, 360, 1120, 210)
d.text((120, 385), "Verify everything on Solana Explorer (devnet):", font=font(26, True), fill=TEXT)
d.text((120, 435), "Program   Ed9JNSRg…FUoqUoE", font=mono(24), fill=ACC)
d.text((120, 475), "Market    6iyL2eNc…BD6Yx  (1001, OPEN)", font=mono(24), fill=ACC)
d.text((120, 515), "Refund    VtsMR6qQ…iwtDraK (100% back)", font=mono(24), fill=ACC)
d.text((80, 620), "AgentOdds — Solana Perps & Prediction Markets Hackathon, Main Track", font=font(24), fill=MUTED)
save(img, "f6")
