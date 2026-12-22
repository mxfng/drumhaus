import {
  Gain,
  ToneAudioNode,
  WaveShaper,
  type ToneAudioNodeOptions,
} from "tone/build/esm/index";

/**
 * Master drum saturation: a waveshaper with an equal-power dry/wet mix.
 *
 * Why not Tone's Distortion: every Tone Effect mixes dry and wet through a
 * CrossFade, and a CrossFade's gains are driven by a ToneConstantSource whose
 * output gain is scheduled to open at now() + lookAhead. When the master bus
 * is built while the page is busy (app load, engine.rebuild()), Chrome can
 * drop that one scheduled event: the gain stays at 0, the CrossFade outputs
 * silence forever, and because saturation sits IN SERIES on the master bus,
 * the whole mix goes silent while every channel still plays. Nothing in the
 * app re-creates the node short of a new master bus, so the silence
 * survives kit and preset loads.
 *
 * This node builds the same signal path from plain Gains, which hold their
 * values from construction and have no start event to lose:
 *
 *   input -> dry gain ----------------> output
 *   input -> waveshaper -> wet gain --> output
 *
 * It is sonically equivalent to Distortion: the curve is Tone's Distortion
 * curve, and the mix follows the CrossFade's equal-power law
 * (dry = cos(wet * PI/2), wet = sin(wet * PI/2)).
 */
class Saturation extends ToneAudioNode<ToneAudioNodeOptions> {
  readonly name = "Saturation";

  readonly input: Gain;
  readonly output: Gain;

  private readonly shaper: WaveShaper;
  private readonly dryGain: Gain;
  private readonly wetGain: Gain;
  private amount = 0;
  private mix = 0;

  constructor(options: {
    distortion: number;
    wet: number;
    oversample: OverSampleType;
  }) {
    super();
    this.input = new Gain({ context: this.context });
    this.output = new Gain({ context: this.context });
    this.shaper = new WaveShaper({ context: this.context, length: 4096 });
    this.shaper.oversample = options.oversample;
    this.dryGain = new Gain({ context: this.context, gain: 1 });
    this.wetGain = new Gain({ context: this.context, gain: 0 });

    this.input.connect(this.dryGain);
    this.input.chain(this.shaper, this.wetGain);
    this.dryGain.connect(this.output);
    this.wetGain.connect(this.output);

    this.distortion = options.distortion;
    this.wet = options.wet;
  }

  /** Drive amount, 0-1 (same scale as Tone's Distortion.distortion). */
  get distortion(): number {
    return this.amount;
  }

  set distortion(amount: number) {
    this.amount = amount;
    this.shaper.setMap(saturationCurve(amount));
  }

  /** Dry/wet mix, 0-1, equal power. */
  get wet(): number {
    return this.mix;
  }

  set wet(mix: number) {
    this.mix = mix;
    this.dryGain.gain.value = Math.cos((mix * Math.PI) / 2);
    this.wetGain.gain.value = Math.sin((mix * Math.PI) / 2);
  }

  dispose(): this {
    super.dispose();
    this.input.dispose();
    this.output.dispose();
    this.shaper.dispose();
    this.dryGain.dispose();
    this.wetGain.dispose();
    return this;
  }
}

/** Tone's Distortion transfer function for a 0-1 drive amount. */
function saturationCurve(amount: number): (x: number) => number {
  const k = amount * 100;
  const deg = Math.PI / 180;
  return (x) =>
    Math.abs(x) < 0.001
      ? 0
      : ((3 + k) * x * 20 * deg) / (Math.PI + k * Math.abs(x));
}

export { Saturation, saturationCurve };
