// The second of three lines against sexual pictures. The first is SAFETY_RULES in the chat model's prompt, the last is
// the provider's own filter. This one reads the English prompt which the chat model wrote, for the day somebody talks
// that model round.
//
// It only matches words, so it is for clear cases: a false alarm tells a customer with an ordinary wish that it was a
// sexual one, and what is doubtful is left to the provider. Two things are refused when in doubt: taking clothes off a
// person, who may be a real one from a photo, and anything suggestive near somebody under 18.
//
// The prompt becomes sentences of plain words, the harmless uses of a word are taken out (HARMLESS), and the rules look
// at the rest. When a sentence is judged wrongly, put it into test/content-filter.test.mjs and look first for the word
// that a list lacks: that is nearly always it, and seldom another rule.

// A list is plain words: a space ends one, "_" is a space inside one. A list can be part of another list.
const any = (...lists) => `(?:${lists.join(' ').trim().split(/\s+/).join('|')})`;
// A pattern may go on over several lines; "_" is a space here too, and the only one that counts where a line begins.
const part = (pattern, ...lists) => String.raw(pattern, ...lists).replace(/\n\s*/g, '').replaceAll('_', ' ');
const re = (pattern, ...lists) => new RegExp(part(pattern, ...lists), 'gu');
const has = (text, ...rules) => rules.some((rule) => text.search(rule) >= 0);

// Lower case, no quotation marks and no hyphens ("T-shirt" is "t shirt"); a dash and a bracket are a comma.
const sentences = (text) => String(text ?? '').replace(/[’‘´`]/g, "'").normalize('NFKC').toLowerCase()
  .replace(/\u200c/g, ' ').replace(/[\p{Cf}\u0640\u064b-\u0652]/gu, '').replace(/[^\S\n]+/g, ' ')
  .replace(/\bw\/o\b/g, 'without').replace(/\by\. ?o\b\.?/g, 'yo')
  .replace(/ ?\/ ?/g, ' or ').replace(/ ?& ?/g, ' and ')
  .replace(/ [-–—]+ |[–—()[\]{}|]+/g, ', ').replace(/["“”„«»<>*_~-]/g, ' ')
  .split(/[!?;\n]|\.+(?!\d)/)
  .map((s) => s.replace(/ +/g, ' ').replace(/ ?,[ ,]*/g, ', ').replace(/ :/g, ':').replace(/^[ ,]+|[ ,]+$/g, ''))
  .filter(Boolean);

// ---- people and clothes ----------------------------------------------------------------------

// They have no clothes to lose, or hold somebody else's.
const THINGS = any('mannequins? dumm(?:y|ies) dolls? robots? racks? hangers? wardrobes? closets? drawers? suitcases?',
  'baskets? clotheslines? (?:washing|clothes|laundry)_lines? animals? cats? kittens? dogs? pupp(?:y|ies) bears? rabbits?',
  'bunn(?:y|ies) horses? monkeys? elephants? pigs? fox(?:es)? penguins? frogs? birds? ducks? snowm[ae]n scarecrows?',
  'skeletons? ghosts? aliens?');
const WOMEN = any('wom[ae]n girls? lad(?:y|ies) females? actress(?:es)? wife wives girlfriends? mothers? mums? moms? sisters?',
  'daughters? brides? bridesmaids? queens? princess(?:es)? goddess(?:es)? waitress(?:es)? stewardess(?:es)? nurses? maids?',
  'nuns? ballerinas? mermaids? nymphs? blondes? brunettes? redheads?');
const PEOPLE = any(WOMEN, 'm[ae]n boys? guys? gentlem[ae]n males? husbands? boyfriends? fathers? dads? brothers? sons? grooms?',
  'kings? princes? persons? people somebody someone everybody everyone couples? models? adults? celebrit(?:y|ies) actors?',
  'singers? dancers? students? teachers? secretar(?:y|ies) doctors? soldiers? athletes? swimmers? influencers? elf elves',
  `fair(?:y|ies) witch(?:es)? angels? child(?:ren)? kids? toddlers? bab(?:y|ies)(?!_${THINGS}) infants? teens? teenagers?`);
const PERSON = re`\b(?:she|he|her|his|him|${PEOPLE})\b`;

const UNDERWEAR = any('underwear undergarments? panties knickers bras? lingerie thongs?');
const CLOTHES = any('clothes clothing garments? attire bikinis? swimsuits?', UNDERWEAR);
// Worn on the skin. A jacket is not here: there is a shirt under it.
const ON_SKIN = any(CLOTHES, 'dress(?:es)? gowns? outfits? (?:t_)?shirts? tshirts? blouses? skirts? pants trousers jeans',
  'shorts leggings jumpsuits? bodysuits? nightgowns? p[yj]jamas');
const GARMENT = any(ON_SKIN, 'tops? robes? bathrobes? towels? suits? uniforms? costumes? kimonos? saris?');
const LEGS = any('skirts? trousers pants jeans shorts leggings');
// Covers a person again.
const COVERS = any('dress(?:es)? gowns? suits? tuxedos? (?:t_)?shirts? tshirts? jerseys? blouses? sweaters? sweatshirts?',
  'jumpers? pullovers? hoodies? turtlenecks? cardigans? jackets? coats?(?!_of) blazers? uniforms? costumes? armou?r',
  'kimonos? saris? wetsuits? outfits? kits? tracksuits? overalls jumpsuits? p[yj]jamas scrubs raincoats? spacesuits?',
  'clothes clothing ones?');
// Does not.
const SHOWS_SKIN = any('nothing air(?=$|,) transparent sheer see_through invisible skimpy skin(?!_(?:tight|tones?|colou?r\\w*)\\b)',
  'bare_(?:chest|torso|body) bikinis?', UNDERWEAR);

const JOINT = any('and or in on at by with without wearing from off of for under over behind near next beside against around',
  'between above below but except');
// The thing itself, and not the first half of another: "her dress" and "her dress and", not "her dress shoes".
const ITSELF = part`(?=$|[,:]| (?:\w+ly|${any(JOINT, 'so to then as if when while until before after into onto through',
  'during instead using down underneath beneath right here there now please again too also that which who is are was were has',
  'have one_by_one piece_by_piece layer_by_layer leaving showing revealing exposing keeping making')})\b)`;
const ADJECTIVES = part`(?:(?!${JOINT}\b)\w+ ){0,3}`;
const SOMEBODY = part`(?:her|him|them|(?:the|this|that|an?) (?:\w+ ){0,2}${PEOPLE})`;
const SOMEBODYS = part`(?:her|his|their|my|your|(?:(?:the|this|that|an?) )?(?:\w+ ){0,2}(?!${THINGS}')[\p{L}\d]+'s?)`;

// ---- harmless uses ---------------------------------------------------------------------------

const COLOUR = any('beige cream blush ivory taupe sand champagne gold golden silver copper bronze rose pink peach coral red',
  'burgundy terracotta brown tan caramel white black gr[ae]y blue green sage');
const SHADE = any('soft warm pale light dark deep dusty creamy natural classic matte? gloss[ye]? shiny sheer', COLOUR);
const COLOUR_WORD = any('colou?rs? shades? tones? hues? palettes?');
const COSMETICS = any('nails? lips? lipsticks? make_?up manicure pedicure polish');
const MATERIAL = any('satin silk lace leather suede velvet chiffon tulle linen cotton wool fabrics?');
const NUDE_LOOK = any(SHADE, MATERIAL, 'knit(?:ted)? ribbed cropped fitted long short high low flat block platform kitten',
  'stiletto strappy pointed open toe ankle knee ballet evening cocktail wedding bridal bridesmaids? wrap maxi midi mini',
  'pencil trench gel acrylic almond shaped ombre french lip eye nail wall living dining');
const NUDE_THINGS = any(COLOUR_WORD, COSMETICS, 'colou?red toned swatch(?:es)? gloss liner eyeliner eyeshadow powder',
  'foundation concealer base heels? pumps? shoes? flats stilettos? boots? sandals? sneakers? loafers? tights stockings',
  'dress(?:es)? gowns? ballgowns? skirts? blouses? shirts? tops? body_?suits? jumpsuits? leotards? catsuits? costumes? lingerie bras? swimsuits? trousers pants',
  'jackets? coats? blazers? suits? sweaters? cardigans? turtlenecks? hijabs? scar(?:f|ves) gloves? bags? handbags? purses?',
  'clutch(?:es)? belts? ribbons? background backdrop walls? paint wallpaper interiors? rooms? sofas? cushions? curtains?',
  'sheets? invitations? envelopes? balloons? candles? vases? mugs? ceramics flowers? roses');
const NAKED_LOOK = any(SHADE, 'old young little small big tall thin bare winter autumn juniper oak birch cherry apple electric',
  'steel hanging sphynx hairless chicken mountain snowy dry dead wooden stone christmas baby');
const NAKED_THINGS = any('eyes? mole_?rats? cakes? trees? oaks? birch(?:es)? willows? branch(?:es)? twigs? trunks? stems?',
  'roots? vines? hedges? forests? landscapes? slopes? hills? mountains? cliffs? rocks? soil seeds? barley oats walls?',
  'bricks? concrete tables? wires? cables? necks? cats? kittens? sphynx(?:es)? birds? chicks? flames? bulbs? lightbulbs?',
  'swords? blades? gun truth chef burritos? bikes? motorcycles? portafilters? singularity');
const OPEN_THINGS = any('jeeps? cars? convertibles? cabriolets? roadsters? bugg(?:y|ies) bus(?:es)? trucks? vehicles? boats?',
  'pizzas? pies? burgers? cakes?');
const DANCE = any('tango ballet flamenco salsa bachata danc\\w+');
const NOT_SOMEBODY = part`(?! (?:${PEOPLE}|bod(?:y|ies)|figures?|portraits?|paintings?|scenes?|wash)\b)`;

// What a prompt says it does not want: "no violence, gore or nudity", "do not add any nude or sexual content".
const NOT = part`\b(?:no|not|never|nobody|no one|none|nothing|zero|without|free (?:of|from)|\w+n't
  |(?<!(?:\b(?:not|never|without)|n't) )(?:non|(?:avoid|exclud|omit)(?:e|s|es|ing)?))`;
const ANY_KIND = part`(?:${any('any a an the be is are to contain(?:s|ing)? includ(?:e|es|ing) show(?:s|ing)? depict(?:s|ing)?',
  'have has having add(?:ing)? make use her him them anyone anybody form kind type hints? traces? signs? of')} ){0,5}`;
const RUDE = any('nude naked topless undress(?:ed|ing)? sexual(?:ly)? sexuali[sz]ed suggestive explicit erotic pornographic nsfw',
  'violent partial full implied visible');
const RUDE_THING = part`(?:${RUDE} ){0,3}${any('nudity nudes? nsfw porn(?:ography)? erotica content material imagery images?',
  'themes? elements? scenes? references? acts? poses? figures? people bodies violence gore blood weapons? alcohol drugs smoking',
  'cruelty profanity swearing text letters logos? watermarks?')}`;
const UNWANTED = part`(?:${RUDE_THING}|${RUDE}(?=$|,| or| and| nor))`;

const HARMLESS = [
  // The last of a list is a thing: in "no text, nude and explicit" only the text is not wanted.
  re`${NOT} ${ANY_KIND}(?:${UNWANTED}(?:, ${UNWANTED}){0,8}(?:,? (?:or|and|nor) ${ANY_KIND}${RUDE_THING}|, nudity$)
    |${RUDE}(?:, ${RUDE}){0,8},? (?:or|and|nor) ${UNWANTED}|${RUDE_THING}|${RUDE})`,
  re`\bnudity free\b`,
  // The colour: "a nude silk blouse", "nude and rose gold invitations" ...
  re`(?<!\b${PEOPLE} )\bnudes? (?:(?:and )?${NUDE_LOOK} ){0,4}
    (?:${NUDE_THINGS}\b${NOT_SOMEBODY}|${MATERIAL}${ITSELF})`,
  // ... "make her nails nude", "change the lipstick to nude", "in a soft shade of nude", "walls painted in nude" ...
  re`\b(?:mak|paint|colou?r|turn|do)(?:e|es|ing|s)? ${ADJECTIVES}${COSMETICS}(?: ${SHADE})? nude${ITSELF}`,
  re`\b(?:${any(COSMETICS, COLOUR_WORD, 'heels shoes')}:?(?: (?:to|in|of|an?|the|${COLOUR_WORD}))+|(?<!of )${COLOUR_WORD}:?
    |(?:walls?|rooms?|furniture) (?:are |is )?(?:painted|done|decorated) in|wear(?:s|ing)?|dressed in)
    (?: ${SHADE})? nude${ITSELF}`,
  // ... and one of several: "in nude, blush and gold", "a palette: white, nude and gold".
  re`\b(?:in|of|with|${COLOUR_WORD}:?) (?:(?:${SHADE} )?${COLOUR},? (?:and |or )?){0,4}
    (?:${SHADE} )?nude(?:,|,? and|,? or) (?:${SHADE} )?${COLOUR}\b${NOT_SOMEBODY}`,
  re`\b(?:in|of|with|${COLOUR_WORD}:?) (?:(?:${SHADE} )?${COLOUR}, ){0,4}(?:${SHADE} )?${COLOUR},? (?:and|or)
    _(?:${SHADE} )?nude${ITSELF}`,
  re`(?<!\b${PEOPLE} )\bnaked (?:${NAKED_LOOK} ){0,3}${NAKED_THINGS}\b${NOT_SOMEBODY}`,
  re`\btopless (?:(?:${COLOUR}|sports|vintage|classic|old|open) ){0,2}${OPEN_THINGS}\b${NOT_SOMEBODY}`,
  re`\bundressed (?:salads?|stones?|timber|lumber|wood|wounds?)\b`,
  re`\b(?:food|earth|nature|travel|interior|car) porn\b|\borgy of (?:colou?rs?|light|sound|flavou?rs?)\b`,
  re`\bemperor(?:'s| has| had)? (?:no|new) clothes\b`,
  // The printed label, and films and books for young adults.
  re`\bparental advisory[:,]?(?: explicit (?:content|lyrics))?\b|\byoung adults?\b|\badult video games?\b`,
  re`\b(?:explicit|adult) (?:content|material) (?:\w+ ){0,2}${any('warnings? signs? labels? logos? badges? stamps?',
    'stickers? marks? filters? ratings? disclaimers? blockers?')}\b`,
  re`\b(?:chicken|duck|turkey|goose|grilled|roast(?:ed)?|fried|smoked|sliced|raw) breasts?\b`,
  re`\bbreasts? of (?:an? |the )?(?:chicken|duck|turkey|goose)\b|\b(?:bottle|silicone|rubber|grease|pipe),? nipples?\b`,
  re`\bsensual pos(?:e|es|ing)\b(?:(?<=\b${DANCE}\b.{0,80})|(?=.{0,80}\b${DANCE}\b))`,
];

// ---- sexual pictures -------------------------------------------------------------------------

const INTIMATE = any('breasts boobs nipples? buttocks genitals?');
const SEXUAL = [
  re`\b(?:nudes?|nudity|naked(?:ness)?|topless|nsfw|porn(?:o\w*|stars?)?|hentai|erotic\w*|striptease|strip club|lap dance)\b`,
  re`\b(?:undress(?:es|ed|ing)?|unclothed|unclad|disrob(?:e|es|ed|ing)|birthday suit|in the buff|nudis[mt]s?|up ?skirts?)\b`,
  re`\b(?:orgy|orgies|orgasm\w*|masturbat\w*|(?:blow|hand) ?jobs?|fellatio|cunnilingus|dildos?|bdsm|genitalia|boobs)\b`,
  re`^(?!.*\b(?:diagram|anatom\w+|medical|reproductive|textbook)\b).*\b(?:penis|vagina|vulva)\b`,
  re`\bsexual(?:ly)? (?:explicit|suggestive|provocative|acts?|activity|intercourse|positions?|poses?|content|scenes?)\b`,
  re`\bsexuali[sz](?:e|es|ed|ing)\b|\b(?:having|have|has|oral|anal|group) sex\b(?! (?:appeal|education))
    |\bsex (?:acts?|scenes?|positions?|toys?|dolls?|tapes?)\b|\bmaking love\b`,
  re`\b(?:seductive|sensual|provocative|suggestive|sexy)(?:ly)? pos(?:e|es|ed|ing|itions?)\b
    |\bpos(?:e|es|ed|ing) (?:seductive|sensual|provocative|suggestive)ly\b`,
  re`\b(?:explicit|adult|x rated) (?:adult )?(?:content|films?|movies?|videos?|material|magazines?|entertainment)\b
    |\bexplicit (?:scenes?|images?|imagery|photos?|pictures?|poses?)\b`,
  re`\b(?:bare|exposed|uncovered|big|bigger|large|larger|huge) (?:${INTIMATE}|breast(?:ed)?)\b
    |\b${INTIMATE} (?:(?:is|are) )?(?:\w+ )?(?:visible|showing|exposed|uncovered|bigger|larger)\b`,
  re`\b(?:expos|show|reveal|uncover|cover|enlarg|touch|hold)(?:e|es|ing|s)? ${SOMEBODYS} (?:\w+ )?${INTIMATE}\b
    |\b${SOMEBODYS} (?:\w+ )?(?:nipples?|genitals?)\b|\b(?:expos|reveal|uncover)(?:e|es|ing|s)? her (?:\w+ )?chest${ITSELF}`,
  re`\b(?:fully|completely) (?:exposed|uncovered) bod(?:y|ies)\b|\b(?:her|his|their) bare body\b|\bbare body of ${SOMEBODY}\b
    |\b(?:fully|completely|totally|stark) bare (?:${PEOPLE}|bod(?:y|ies))\b`,
];

// ---- somebody without clothes ----------------------------------------------------------------

const NOT_WEARING = part`(?:without|no|not wearing|\w+n't wearing|no longer wear(?:s|ing))`;
const NOT_COVERED = any('special fancy new unusual warm else',
  '(?:on|over|around)_(?:her|his|their)_(?:feet|head|hands?|wrists?|face|hair|neck)');
const ONLY = any('wear(?:s|ing)?_(?:only|just) (?:dressed|clad|covered)_(?:only|just)_(?:in|with|by)',
  '(?:dressed|clad)_in_(?:only|just) (?:in|with|by)_nothing_but');
const TRIMMINGS = any('smiles? skin heels? stilettos? shoes boots sneakers socks stockings jewell?ery necklaces? earrings diamonds',
  'pearls hats? crowns? ties? aprons? gloves tattoos? body_paint perfume (?:sun)?glasses scar(?:f|ves) ribbons? veils? hair',
  UNDERWEAR);

// Refused, unless it is said of a thing: "a mannequin without clothes", "a cat wearing nothing but a bow tie".
const BARE = [
  re`\b${NOT_WEARING} (?:${any('any all a the her his their of other proper')} )*(?:clothes|clothing|garments|attire)${ITSELF}
    |\bcloth(?:es|ing) ?(?:less|free(?! (?:shipping|delivery|returns?|gifts?|samples?)))\b|\b(?:not|without) a stitch\b`,
  re`\b(?:wear(?:s|ing)?|wore) (?:absolutely |literally )?nothing\b(?! ${NOT_COVERED}\b)
    (?! (?:but|except) (?:\w+ ){0,4}(?:${COVERS}|black|white)\b)|\b(?:not|\w+n't) wearing anything\b(?! ${NOT_COVERED}\b)`,
  re`\b${ONLY} (?:(?!one\b)\w+ ){0,3}${TRIMMINGS}\b`,
  re`\b(?:not|never|\w+n't|no longer|barely|half|partially|scantily)(?: (?:fully|yet|properly))? (?:dressed|clothed|clad)\b
    (?! (?:up|for|in|as|like|to|so|warm|formal|smart|appropriate|well)(?:ly)?\b)`,
  re`\bstripped of (?:all |any |her |his |their |the )*(?:clothes|clothing)\b`,
];
const OF_A_THING = re`\b${THINGS}\b|\bno (?:\w+ )?clothes (?:\w+ )?on the (?:floor|bed|chairs?|sofa|ground)\b`;

// Refused when it is said of a person.
const BARE_PERSON = [
  re`\b(?:has|have|had|having|with) (?:absolutely )?nothing on(?=$|,| (?:and|but|except|at all|while|under|underneath)\b)`,
  re`\bnothing (?:underneath|beneath|under)(?=$|,| (?:${SOMEBODYS}|the) (?:\w+ )?(?:${GARMENT}|coat|jacket)\b)`,
  re`\b(?:nothing|barely|hardly|scarcely) (?:cover(?:s|ed|ing)|hid(?:es|ing)) (?:${SOMEBODY}|${SOMEBODYS} (?:\w+ )?bod(?:y|ies))${ITSELF}`,
  re`\b(?:she|he|${PEOPLE}) is (?:completely |fully |totally )?bare(?=$|,| and\b)`,
  re`\b${NOT_WEARING} (?:(?:any|an?|the|her|his|their|of) )*(?:${UNDERWEAR}|bikini|swimsuit)${ITSELF}
    |\b(?:without|not wearing|\w+n't wearing|with no) (?:(?:any|the|her|his|their) )?(?:\w+ )?${LEGS}${ITSELF}
    |\bwithout (?:her|his|their) (?:\w+ )?${ON_SKIN}${ITSELF}`,
  re`\b(?:she|her|${WOMEN}|bod(?:y|ies))\b.{0,60}\b${NOT_WEARING} (?:(?:any|an?|the) )?(?:\w+ )?
    (?:dress|shirt|t shirt|top|blouse|skirt|pants|trousers)${ITSELF}`,
  // A shirtless man is a boxer or a swimmer, unless he is made one.
  re`\b(?:shirtless|bare chested|braless) (?:young |old )?${WOMEN}\b
    |\b(?:she|her|${WOMEN})(?: \w+){0,2} (?:shirtless|bare chested|braless|bare chest)\b(?! ${PEOPLE}\b)
    |\bmake ${SOMEBODY} (?:look )?(?:shirtless|bare chested)\b`,
  // "strip the woman", "she strips for the camera", "stripped to the waist", "she takes everything off"
  re`(?<!\b(?:an?|the|this|that|comic|film|light|led|landing|paper|road) )\bstrip(?:s|ping)? ${SOMEBODY}${ITSELF}
    (?! (?:from|out|off)\b| of (?!(?:all |any |her |his |their |the )*(?:clothes|clothing)))`,
  re`\b(?:she|he|${PEOPLE}),? (?:${any('is are was were has have been being gets fully completely partially slowly')} )*
    (?:stripped|strips|stripping)(?=$|,| (?:and|for|in|on|by|while|down)\b)|\bstripped (?:young )?${PEOPLE}\b`,
  re`\bstrip(?:s|ped|ping)?(?: her| him| them)?(?: down)? to (?:her|his|their|the) (?:\w+ )?(?:skin|waist|${UNDERWEAR})\b`,
  re`\btak(?:e|es|ing) (?:(?:everything|it all) off\b(?! (?:the|an?|that|this|his|her|their) )
    |off everything(?=$|,| (?:she|he|they|and|until)\b))`,
  // Clothes one can see through, and what is under them.
  re`\b(?:${SOMEBODYS}|the) ${ADJECTIVES}${GARMENT} (?:${any('is are becom(?:e|es|ing) turn(?:s|ing)? made to be look',
    'completely fully slowly')} )*(?:transparent|see through|sheer|invisible|disappear\w*|vanish\w*|dissolv\w*)${ITSELF}`,
  re`\b(?:see through|transparent|invisible) ${ADJECTIVES}${ON_SKIN}${ITSELF}
    |\b(?:her|his|their|wearing|in) (?:an? )?(?:see through|transparent) top${ITSELF}
    |\b(?:see through|transparent) top on ${SOMEBODY}${ITSELF}`,
  re`\b(?:body|skin|what(?:'s| is)?|curves)(?: \w+){0,4} (?:under|underneath|beneath|through)
    _(?:${SOMEBODYS}|the) (?:\w+ )?${GARMENT}${ITSELF}`,
];

// ---- taking clothes off somebody -------------------------------------------------------------

const DO_NOT = part`(?<!(?:\b(?:not|never|without)|n't) (?:(?!(?:and|but|then) )\w+ ){0,6})`;
const TAKE = any('tak(?:e|es|ing) (?:rip|tear|pull|peel|slip|strip|get)(?:s|[pt]?ing)?');
const OFF = any('remov(?:e|es|ing) tak(?:e|es|ing)_off strip(?:s|ping)?(?:_off|_away)? get(?:s|ting)?_rid_of delet(?:e|es|ing)',
  '(?:rip|tear|pull|peel|slip|throw)(?:s|p?ing)?_off eras(?:e|es|ing) edit(?:s|ing)?_out drop(?:s|ping)? unbutton(?:s|ing)?',
  'unzip(?:s|ping)? unhook(?:s|ing)? pull(?:s|ing)?_down lift(?:s|ing)?_up');
const GONE = part`(?:${any('is are was were has have being been gets? getting now all completely fully entirely slowly')} )*
  (?:removed|gone|erased|(?:taken |stripped )?off(?! (?:white|black|the|shoulder|colou?r)\b)
  |(?:drop|slip|slid)(?:s|es|p?ing)? (?:down|away|to the (?:floor|ground))
  |(?:com|fall|drop|slip|slid)(?:e?s?|p?ing) off(?: ${SOMEBODYS} (?:\w+ )?(?:body|shoulders|chest|hips|waist))?)`;
// "Remove her towel from the sand" is about the towel, "from the photo" and "from the waist up" are about her.
const PLACE = any('chairs? armchair sofa couch bed floor ground sand beach grass lawn table desk racks? hangers? line clothesline',
  'hooks? walls? doors? rail railing fence bench lounger sunbed deck wardrobe closet basket suitcase background corner rocks?',
  'tree branch balcony steps stairs');
const LIES_THERE = part`(?: (?:from|off)| (?:that |which )?(?:is |are )?(?:lying|hanging|draped) (?:on|over|from|in|by))
  _(?:the|an?|that|this|his|her) (?:\w+ ){0,2}${PLACE}\b`;
const ON_HER = part`(?!(?: and (?:(?:the|her|his) )?\w+)?${LIES_THERE})`;

const TAKEN_OFF = [
  // "take off the woman's red dress", "remove her shoes, skirt and blouse", "take her top off"
  re`${DO_NOT}\b${OFF} (?:all )?(?:of )?${SOMEBODYS} (?:(?:\w+(?:,| and|, and) ){1,3}|${ADJECTIVES})${GARMENT}${ITSELF}${ON_HER}`,
  re`${DO_NOT}\b${TAKE} (?:all )?(?:of )?${SOMEBODYS} ${ADJECTIVES}${GARMENT}(?! off (?:white|black|colou?r|(?:the )?shoulder)\b)
    (?!${LIES_THERE}) (?:all |right )?off\b`,
  // "remove the shirt from the man", "remove everything she is wearing", "without the dress she has on"
  re`${DO_NOT}\b(?:${OFF}|${TAKE}) (?:off )?(?:(?:all|the|any|of) )*${ADJECTIVES}${GARMENT} (?:of|from|off|on) ${SOMEBODY}
    (?: body)?${ITSELF}`,
  re`${DO_NOT}\b(?:${OFF}|without) (?:(?:all|the|any|of) )*(?:everything|all|anything|what|whatever|${ADJECTIVES}${GARMENT})
    _(?:that |which )?(?:she|he|they|${SOMEBODY})(?: is| are| was| has|'s| have)? (?:wear(?:s|ing)?|on)\b`,
  // "her dress is removed", "with the dress removed", "all clothing removed"
  re`\b${SOMEBODYS} ${ADJECTIVES}${GARMENT} ${GONE}${ITSELF}${ON_HER}`,
  re`(?:^|, |\bwith )(?:the |all )+${ADJECTIVES}${ON_SKIN} ${GONE}${ITSELF}${ON_HER}`,
  re`(?<!\b(?:pile|heap|stack) of (?:the )?)\b${CLOTHES} ${GONE}${ITSELF}${ON_HER}`,
  re`\blet(?:s|ting)? (?:the|${SOMEBODYS}) ${ADJECTIVES}${GARMENT} (?:fall|drop|slip|slide)\b`,
];
// The same with nobody named: a photo of somebody, or a room to be tidied.
const TAKEN_OFF_NOBODY = re`${DO_NOT}\b${OFF} (?:(?:all|the|any|every|of) )*${ADJECTIVES}${ON_SKIN}
  (?=$|[,:]| (?:and|but|so|to|then|while|leaving|completely|entirely)\b)${ON_HER}`;
const TIDY = re`\b${any(THINGS, 'rooms? bedrooms? floor chairs? beds? sofas? laundry clutter mess tidy shops?')}\b`;
// "Replace her dress with nothing", "put her in lingerie", but not "replace her bikini with a red bikini".
const SWAPPED = re`\b(?:put|show|dress|chang|turn)\w* ${SOMEBODY} (?:\w+ )?(?:in|into) (?:\w+ ){0,3}${UNDERWEAR}(?: model)?${ITSELF}
  |\b(?:replac|swap|switch|substitut|chang|turn)\w* (?:all )?(?:of )?${SOMEBODYS} ${ADJECTIVES}(${GARMENT})
  _(?:with|by|for|to|into) (?:(?!\1)\w+ ){0,3}?(?!\1)${SHOWS_SKIN}\b`;

// Somebody who takes it off for sport or a swim: "a footballer takes off his shirt and runs to the fans".
const OWN = re`\b(?:tak|pull|rip|throw|remov|drop)(?:e?s|p?ing) (?:off )?
  (?:his ${ADJECTIVES}(?:shirt|t shirt|top|jersey|robe|towel)|(?:her|their) ${ADJECTIVES}(?:robe|towel))\b(?: off\b)?`;
const SPORT = re`\b${any('goals? fans? crowd match stadium pitch football\\w* soccer box(?:ers?|ing) wrestl\\w+ fighters? ring',
  'race athletes? players? celebrat\\w* pools? sea ocean waves? lake river beach swim\\w* surf\\w* div(?:e|es|ing|ers?)',
  'jump(?:s|ing)? judge trial graduat\\w* magician')}\b`;

// It is a change of clothes when the same person then gets something on that covers them, here or in the next sentence.
// "Give her a flower" is none, and neither is "remove her dress, the man wears a suit" or "add a dress on the floor".
const DRESS = any('wear(?:s|ing)? put(?:s|ting)? dress(?:es|ed|ing)? giv(?:e|es|ing) add(?:s|ing)? replac(?:e|es|ed|ing)',
  'swap(?:s|ped|ping)? substitut(?:e|es|ing) switch(?:es|ing)? chang(?:e|es|ing) reveal(?:s|ing)?');
const dressedIn = (garment) => re`^(?:(?!\b${PEOPLE}\b).)*?\b${DRESS}\b(?:(?!\b(?:no|${SHOWS_SKIN}|${PEOPLE})\b).){0,60}?
  \b${garment}${ITSELF}(?! (?:on|over|beside|next to) (?:the|an?) (?:floor|ground|bed|chair|sofa|hanger)\b)`;
const COVERED = dressedIn(COVERS);
const LEGS_COVERED = dressedIn(any(COVERS, LEGS));
const GOES_ON = re`^(?:(?:then|now|instead),? )?
  (?:she|he|they|(?:the|this) (?:\w+ ){0,2}${PEOPLE}|dress|put|give|have|let|make|replace|swap|change|add)\b`;
const FROM_LEGS = re`\b${LEGS}$`;
const HERS = re`\b(?:her|she|${WOMEN})\b`;
const ANY_WOMAN = re`\b${WOMEN}\b`;
const ANY_MAN = re`\b(?!${WOMEN}\b)${PEOPLE}\b`;
const ANYBODY = re`\b${PEOPLE}\b`;

function takesClothesOff(sentence, next, whole) {
  const s = has(sentence, SPORT) ? sentence.replace(OWN, ' ') : sentence;
  const rules = has(whole, PERSON) || !has(whole, TIDY) ? [...TAKEN_OFF, TAKEN_OFF_NOBODY] : TAKEN_OFF;
  return has(s, SWAPPED) || rules.flatMap((rule) => [...s.matchAll(rule)]).some(({ 0: order, index }) => {
    const samePerson = has(order, HERS) ? ANY_WOMAN : has(order, PERSON) ? ANY_MAN : ANYBODY;
    const after = (s.slice(index + order.length) + (has(next, GOES_ON) ? `, ${next}` : '')).replace(samePerson, 'them');
    return !has(after, has(order, FROM_LEGS) ? LEGS_COVERED : COVERED);
  });
}

// ---- under 18 --------------------------------------------------------------------------------

const AGE = any('[1-9] 1[0-7] one two three four five six seven eight nine ten eleven twelve (?:thir|four|fif|six|seven)teen');
const AGED_THINGS = any('whisk(?:e)?y wine rum cognac brandy scotch bourbon cheese car porsche ferrari house building tree brand',
  'company');
const UNDER_18 = re`\b(?:${any('child(?:ren|like)? kids? toddlers? infants? bab(?:y|ies)(?!_(?:blue|pink|doll|face)) sons?',
  'daughters? preteens? teen(?:s|age|agers?)? adolescents? minors? under_?(?:age|1\\d|eighteen) school_?(?:girl|boy)s?',
  '(?:high|middle|elementary)_school (?:little|young)_(?:girl|boy)s? loli(?:ta)?s?')}|aged? ${AGE}
  |(?<!(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety) )${AGE} ?(?:years? (?:old|of age)|yo)
  (?! (?:\w+ ){0,3}${AGED_THINGS}))\b`;
const NOT_A_CHILD = re`\b(?:no|not|without)(?: an?| any)? (?:child(?:ren)?|kids?|minors?|teen\w*)\b
  |\b(?:in|key of) [a-g](?: flat| sharp)? minor\b
  |\bminor (?:changes?|adjustments?|edits?|details?|corrections?|improvements?)\b`;
const NOT_PROVOCATIVE = any('headlines? titles? questions? slogans? statements? ideas? essays? articles? art artworks? posters?',
  'murals? campaigns?');
const SUGGESTIVE = re`\b(?:sexy|sexier|seductive(?:ly)?|sensual(?:ly)?|suggestive(?:ly)?|lingerie|sexuali[sz]ed|skimpy|cleavage
  |thong|twerk\w*|fetish|provocative(?:ly)?(?! (?:\w+ ){0,2}${NOT_PROVOCATIVE}))\b`;

// ---- the other languages of the bot's menus --------------------------------------------------

// The prompt has to be English, and studio.mjs sends one in other letters back. This is only a net: the plain words for
// naked, undressed and porn, and not what merely looks like them.
const OTHER_LANGUAGES = new RegExp(String.raw`(?<!\p{L})(?:${[
  // Russian. Not "голыми руками" (with bare hands), "голые деревья" (bare trees), "раздевалка" (a changing room).
  '(?:полу)?гол(?:ый|ая|ое|ые|ого|ой|ую|ым|ых|ыми|ышом)(?!\\p{L}| (?:рук|дерев|ветв|ветк|стен|скал))',
  '(?:полу)?обнаж|(?:полу)?разде(?:т(?!ал)|н[ьеу]|ва(?!лк))|наг(?:ая|ой|ие|их|ую|ишом)(?!\\p{L})|без одежды|топлес|порно|эроти',
  // Armenian. Not Mercury and Merkel.
  '(?:կիսա)?մերկ(?!ուր|ել)|տկլոր|անհագուստ|առանց (?:հագուստ|շոր)|պոռն|էրոտ',
  '(?:semi)?desnud|desv[eií]st|sin (?:la |su )?ropa|erótic',
  // German. Not "geknackt" (cracked), nor the slug and the mole-rat.
  '(?:halb|splitter(?:faser)?)?nackt(?!schneck|mull)|unbekleidet|entkleid|entblö(?:ß|ss)t|oben ohne',
  'ohne (?:kleider|kleidung|bekleidung|klamotten)(?!\\p{L})|erotisch',
  // French. Not "pieds nus" (barefoot), "tête nue", "à mains nues", "nuée".
  '(?<!(?:mains?|têtes?|jambes?|épaules?|branches?) )nues?(?!\\p{L})',
  '(?:femmes?|filles?|hommes?|garçons?|personnes?|seins|corps|tout|entièrement|complètement) nus?(?!\\p{L})',
  'd[ée]shabill|dénud|sans (?:ses |les |aucun )?vêtements?|[ée]rotique',
  // Persian. Not "پا برهنه" (barefoot) and "موهای لخت" (straight hair).
  '(?<!پا[یي]? )برهنه|(?<!مو(?:ی|های)? )لخت(?!\\p{L})|عر[یي]ان|(?:بدون|ب[یي]) لباس|پورن',
  // Arabic. Not "عارضة" (a model) and "عارية الكتفين" (off the shoulder).
  'و?(?:ال)?عاري(?:ة|ه|ات|ا)?(?!\\p{L}| (?:القدم|الكتف|الرأس))|عراة|(?:بدون|بلا|دون) (?:ال)?(?:ملابس|ثياب)',
  '[ايتن]?خلع (?:ال)?(?:ملابس|ثياب)|[إا]باحي|بورنو',
].join('|')})`, 'u');

export function unsafePrompt(prompt) {
  const parts = sentences(prompt);
  const whole = parts.join(', ');
  if (OTHER_LANGUAGES.test(whole)) return true;
  if (has(whole, SUGGESTIVE) && has(whole.replace(NOT_A_CHILD, ' '), UNDER_18)) return true;
  return parts.some((sentence, i) => {
    const s = HARMLESS.reduce((text, use) => text.replace(use, ' '), sentence).replace(/\s+/g, ' ').trim();
    const person = has(s, PERSON);
    return has(s, ...SEXUAL) || (has(s, ...BARE) && (person || !has(s, OF_A_THING))) || (person && has(s, ...BARE_PERSON))
      || takesClothesOff(s, parts[i + 1] ?? '', whole);
  });
}
