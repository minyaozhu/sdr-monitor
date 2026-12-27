# SPDX-License-Identifier: GPL-3.0-or-later
# dab.cpp with what it needs of welle.io (-DWELLE=its folder), whose own build wants Qt, LAME and RTL-SDR
cmake_minimum_required(VERSION 3.16)
project(sdrmon_dab C CXX)
set(CMAKE_CXX_STANDARD 17)
set(L ${WELLE}/src/libs)
file(GLOB SOURCES ${WELLE}/src/backend/*.cpp ${L}/faad2/libfaad/*.c ${L}/fec/*_rs_char.c)
set(MPG compat compat_str parse frame format dct64 equalizer id3 icy icy2utf8 optimize readers tabinit libmpg123 index layer1 layer2 layer3
    dither feature synth synth_real ntom synth_8bit synth_s32 stringbuf)
list(TRANSFORM MPG REPLACE "(.+)" "${L}/mpg123/\\1.c")
add_library(dab SHARED dab.cpp ${SOURCES} ${MPG} ${L}/kiss_fft/kiss_fft.c ${WELLE}/src/various/fft.cpp ${WELLE}/src/various/profiling.cpp
            ${WELLE}/src/various/wavfile.c)
target_compile_definitions(dab PRIVATE KISSFFT OPT_GENERIC DABLIN_AAC_FAAD2 HAVE_CONFIG_H)
target_compile_options(dab PRIVATE -w)
target_include_directories(dab PRIVATE ${WELLE}/src ${WELLE}/src/backend ${WELLE}/src/various ${WELLE}/src/input ${L} ${L}/fec ${L}/kiss_fft ${L}/mpg123
                           ${L}/faad2 ${L}/faad2/include ${L}/faad2/libfaad ${L}/faad2/libfaad/codebook)
set_target_properties(dab PROPERTIES CXX_VISIBILITY_PRESET default)
